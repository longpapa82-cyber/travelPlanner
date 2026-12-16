Reviewed all **34 non-spec TypeScript files** in `backend/src/auth/` (**2,800 lines**): the controller, service, module, 13 DTO files, 10 guards, five strategies, and the constants, decorator, and response-interface files. Found **22 findings: 1 CRITICAL, 14 HIGH, 7 MEDIUM, and 0 LOW**. The most urgent issues are a direct 2FA-token bypass, OAuth login/state weaknesses, and non-atomic consumption of authentication credentials; recovery and Apple integration also contain reproducible correctness failures.

Scope and validation: this is a review of the current working-tree files, excluding all `*.spec.ts` files. Validation used static inspection and in-memory execution of the reviewed TypeScript with synthetic inputs and mocked collaborators, plus the installed class-validator, otplib, and Passport libraries. Public provider/library documentation was consulted where a contract needed verification. No application server, live account, database, build, or application test suite was run. Imported application services, entities, migrations, global middleware/throttle configuration, and frontend code are outside scope; their internals and deployed configuration are not assumed to be correct or incorrect. The only filesystem output is this report.

### [CRITICAL] 2FA-pending JWTs are accepted as full access tokens

- **File:** `backend/src/auth/strategies/jwt.strategy.ts:20`
- **Problem:** Password login signs a `type: '2fa-pending'` token with the same secret used for access tokens. JwtStrategy verifies that secret but never checks `type`, then drops the claim when building the principal. JwtAuthGuard rejects only `scope: 'pending_verification'`. Consequently, someone who knows the password can submit the temporary token directly as a Bearer token to JwtAuthGuard-protected endpoints such as `/auth/me`, without completing 2FA. An in-memory execution of the actual strategy and guard accepted this principal.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:305
      // Check if 2FA is enabled
      if (user.isTwoFactorEnabled) {
        const tempToken = await this.jwtService.signAsync(
          { sub: user.id, type: '2fa-pending' },
          {
            secret: this.configService.get<string>('jwt.secret'),
            expiresIn: '5m',
          },
        );
        return { requiresTwoFactor: true, tempToken };
  
  // backend/src/auth/strategies/jwt.strategy.ts:25
      const user = await this.usersService.findByIdOrNull(payload.sub);
      if (!user) {
        throw new UnauthorizedException('User not found');
      }
      return {
        userId: payload.sub,
        email: payload.email,
        isEmailVerified: user.isEmailVerified,
        // V112 fix #3: propagate scope so PendingVerificationGuard / normal
        // auth guards can distinguish resume tokens from full access tokens.
        scope: payload.scope,
      };
  
  // backend/src/auth/guards/jwt-auth.guard.ts:19
      const scope = (user as { scope?: string }).scope;
      if (scope === JWT_SCOPE_PENDING_VERIFICATION) {
        throw new UnauthorizedException(
          'Pending-verification token cannot access this endpoint',
        );
      }
      return user;
  ```

- **Fix:** Give every JWT an explicit purpose and validate it against an allowlist at each authentication boundary. Require an access-token purpose for normal routes; accept 2FA challenges only at the second-factor endpoint. Use separate signing keys or audiences for challenges as additional isolation, and validate required claims at runtime.

### [HIGH] OAuth login bypasses enabled local 2FA

- **File:** `backend/src/auth/auth.service.ts:769`
- **Problem:** All three browser providers and both native token endpoints converge on oauthLogin(), which issues full access and refresh tokens without checking `user.isTwoFactorEnabled`. The password login path has that check, but social accounts can enable the same local 2FA feature and never be challenged during OAuth login. An in-memory call using an existing social account with 2FA enabled returned full tokens.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:769
      this.updateLoginMetadata(user.id, userAgent);
  
      // Generate JWT tokens
      const tokens = await this.generateTokens(user.id, user.email || '');
  
      return {
        user: {
          id: user.id,
          email: user.email ?? null,
          name: user.name,
          provider: user.provider,
          profileImage: user.profileImage ?? null,
          isEmailVerified: user.isEmailVerified,
        },
        ...tokens,
      };
  
  // backend/src/auth/auth.service.ts:884
        const oauthUser: OAuthUserData = {
          providerId: payload.sub,
          email: payload.email,
          name: payload.name || payload.email || 'Google User',
          profileImage: payload.picture,
          provider: 'GOOGLE',
        };
  
        return this.oauthLogin(oauthUser, userAgent);
  ```

- **Fix:** Centralize the post-primary-authentication decision for password and OAuth logins. After resolving an existing account, return a purpose-restricted second-factor challenge whenever local 2FA is enabled, and issue the full token pair only after successful verification. Update the OAuth response types and code-exchange flow accordingly.

### [HIGH] OAuth state validation never rejects an invalid callback

- **File:** `backend/src/auth/auth.controller.ts:396`
- **Problem:** Missing state returns undefined; mobile state is accepted even after a nonce mismatch or expiry; legacy platform strings bypass verification. The purported web rejection also returns undefined, which the callbacks treat as a valid web destination before issuing an exchange code. Initial guards generate a nonce only when a mobile platform is present. Thus these server callbacks do not enforce binding to the initiating browser/session and permit login-CSRF/account-substitution flows. In-memory checks confirmed that missing state, a mismatched mobile nonce, and a mismatched web nonce all return normally.
- **Evidence:**

  ```ts
  // backend/src/auth/guards/google-auth.guard.ts:28
      const request = context.switchToHttp().getRequest();
      const platform = extractPlatformFromRequest(request);
      if (platform && !request.query?.code) {
        // Encode nonce + platform together so the callback can both verify CSRF
        // and determine the redirect destination from a single state value.
        // The nonce is a 16-byte CSPRNG value stored in the session for 5 min.
        const nonce = randomBytes(16).toString('hex');
        if (!request.session) request.session = {} as any;
        request.session['oauth_nonce'] = {
          value: nonce,
          expiresAt: Date.now() + 5 * 60 * 1000,
        };
        const payload = JSON.stringify({ nonce, platform });
        return { state: Buffer.from(payload).toString('base64url') };
      }
      return {};
  
  // backend/src/auth/auth.controller.ts:341
      const platform = this.extractAndVerifyOAuthState(req);
      const code = await this.authService.createOAuthTempCode(req.user);
      res.redirect(this.buildOAuthRedirectUrl(platform, code));
  
  // backend/src/auth/auth.controller.ts:399
      const rawState = req.query?.state as string | undefined;
      if (!rawState) return undefined;
  
  // backend/src/auth/auth.controller.ts:422
          // Nonce mismatch or expired — reject for web flows, allow for mobile
          // (mobile deep-link callbacks arrive without session cookies so nonce
          // verification via session is unavailable; the custom-scheme target
          // already restricts who can receive the callback).
          if (parsed.platform === 'ios' || parsed.platform === 'android') {
            return parsed.platform;
          }
          // Web flow with bad nonce — reject
          return undefined;
        }
      } catch {
        // Not JSON — fall through to legacy plain-string check
      }
  
      // Legacy format: bare platform string (no nonce) — mobile only
      if (rawState === 'ios' || rawState === 'android') return rawState;
      return undefined;
  ```

- **Fix:** Require a server-issued, expiring, single-use state value for every provider and platform, and throw on missing, malformed, mismatched, or expired state before creating an exchange code. Remove the legacy and mobile bypasses. Bind mobile transactions to a securely maintained initiation secret or PKCE verifier when session cookies are unavailable; a deep-link destination alone does not prove who initiated login.

### [HIGH] An email match can replace an existing OAuth identity

- **File:** `backend/src/auth/auth.service.ts:716`
- **Problem:** When a provider/subject lookup misses, matching the same email and provider is enough to overwrite the existing account's providerId and log in as that account. No proof of access to the original subject is required. Google and Kakao strategies also discard email verification/validity signals, and new OAuth rows are marked verified unconditionally. A different provider subject presenting a reused or non-authoritative email can therefore inherit the previous account and its data. Google explicitly documents that third-party email ownership can change even when `email_verified` remains true; provider subject IDs are the identity key. See [Google's backend authentication guidance](https://developers.google.com/identity/sign-in/web/backend-auth) and [Kakao's user-information contract](https://developers.kakao.com/docs/en/kakaologin/rest-api).
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:716
      if (!user) {
        if (oauthUser.email) {
          const existing = await this.usersService.findByEmail(oauthUser.email);
          if (existing) {
            if (existing.provider === provider) {
              // Re-link: same email + same provider but providerId changed (e.g. Kakao
              // re-issues a new providerId after the user unlinks the app and re-auths).
              await this.usersService.update(existing.id, {
                providerId: oauthUser.providerId,
                ...(oauthUser.name && { name: oauthUser.name }),
                ...(oauthUser.profileImage && {
                  profileImage: oauthUser.profileImage,
                }),
              });
              user = existing;
              user.providerId = oauthUser.providerId;
  
  // backend/src/auth/auth.service.ts:749
          user = await this.usersService.createOrFindOAuthUser({
            email: oauthUser.email,
            name: oauthUser.name,
            provider,
            providerId: oauthUser.providerId,
            profileImage: oauthUser.profileImage,
            isEmailVerified: true,
          });
  
  // backend/src/auth/strategies/google.strategy.ts:36
      const user = {
        providerId: id,
        email: emails[0].value,
        name: displayName,
        profileImage: photos?.[0]?.value || null,
        provider: 'GOOGLE' as const,
      };
  
  // backend/src/auth/strategies/kakao.strategy.ts:45
        const user = {
          providerId: id.toString(),
          email: kakao_account?.email || null,
          name: kakao_account?.profile?.nickname || 'Kakao User',
          profileImage: kakao_account?.profile?.profile_image_url || null,
          provider: 'KAKAO' as const,
        };
  ```

- **Fix:** Treat provider plus immutable subject as the account identity. Never silently replace a subject solely because email matches; require authenticated account linking or a recovery flow that proves ownership of the existing account. Preserve and validate provider verification signals before treating an email as verified or eligible for email-based authorization.

### [HIGH] Refresh-token rotation permits concurrent replay

- **File:** `backend/src/auth/auth.service.ts:511`
- **Problem:** The rotation check reads the JTI and deletes it in separate cache operations. Two requests can both read the same live entry before either deletion, then both mint independent valid refresh tokens. Deleting an already deleted key does not invalidate the second request. This defeats the intended single-use property and lets a replay race establish another session. A barrier-controlled in-memory check produced two successful rotations from one token.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:510
        // Check if refresh token has been revoked (rotation check)
        if (payload.jti) {
          const stored = await this.cacheManager.get(`refresh:${payload.jti}`);
          if (!stored) {
  
  // backend/src/auth/auth.service.ts:526
            throw new UnauthorizedException('Refresh token revoked');
          } else {
            // Invalidate old refresh token (one-time use)
            await this.cacheManager.del(`refresh:${payload.jti}`);
          }
        }
  
  // backend/src/auth/auth.service.ts:568
        // Generate new tokens (with new jti)
        const tokens = await this.generateTokens(payload.sub, payload.email);
  ```

- **Fix:** Atomically consume the refresh entry, using Redis GETDEL or a transactional/Lua compare-and-consume operation, and require the consumed value to match the subject. Require a JTI on every accepted refresh token. Track token families so detected reuse can revoke descendants rather than leaving a stolen successor active.

### [HIGH] OAuth exchange codes can be redeemed more than once

- **File:** `backend/src/auth/auth.service.ts:668`
- **Problem:** The supposedly one-time OAuth code is fetched and deleted separately. Concurrent exchanges can both read the identity payload and call oauthLogin(), creating multiple sessions from the same code. This is independent of the callback-state issue: fixing CSRF does not make code consumption atomic. An in-memory concurrency check returned two successful exchanges.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:668
      const data = await this.cacheManager.get<string>(`oauth:code:${code}`);
      if (!data) {
        throw new UnauthorizedException('Invalid or expired OAuth code');
      }
  
      // One-time use: delete immediately
      await this.cacheManager.del(`oauth:code:${code}`);
  
      const oauthUser: OAuthUserData = JSON.parse(data) as OAuthUserData;
      return this.oauthLogin(oauthUser, userAgent);
  ```

- **Fix:** Consume the code atomically and reject requests that did not obtain the consumed value. Bind the exchange to the initiating transaction/client verifier as part of that atomic validation.

### [HIGH] Backup-code consumption races can reuse or restore recovery credentials

- **File:** `backend/src/auth/auth.service.ts:472`
- **Problem:** Both reauthentication and second-factor login read an array of backup-code hashes, remove an entry locally, and write the entire remaining array without checking whether another request already consumed a code. Concurrent use of the same code can succeed twice. Concurrent use of different codes can overwrite the other request's removal and restore a consumed code. The reauthentication path is reachable with the generated ten-character codes even though the login DTO currently blocks them. An in-memory check accepted the same recovery code twice.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:472
      if (user.twoFactorBackupCodes) {
        const codeHash = this.hashBackupCode(code.toUpperCase(), user.id);
        const idx = user.twoFactorBackupCodes.indexOf(codeHash);
        if (idx !== -1) {
          const remaining = [...user.twoFactorBackupCodes];
          remaining.splice(idx, 1);
          await this.usersService.updateBackupCodes(user.id, remaining);
          this.logger.warn(
            `2FA backup code used for re-auth by user ${user.id}. Remaining: ${remaining.length}`,
          );
          return true;
        }
  
  // backend/src/auth/auth.service.ts:1211
        const codeHash = this.hashBackupCode(code.toUpperCase(), user.id);
        const idx = user.twoFactorBackupCodes.indexOf(codeHash);
        if (idx !== -1) {
          isValid = true;
          usedBackupCode = true;
          const remaining = [...user.twoFactorBackupCodes];
          remaining.splice(idx, 1);
          remainingBackupCodes = remaining.length;
          await this.usersService.updateBackupCodes(user.id, remaining);
          await this.cacheManager.del(backupLockKey);
  ```

- **Fix:** Consume a backup code through a conditional database mutation or a transaction with a row lock, and succeed only when exactly one previously unused code was consumed. Prefer individual hashed-code records with an atomic used/deleted state over whole-array replacement.

### [HIGH] Read-modify-write lockout counters lose concurrent failures

- **File:** `backend/src/auth/auth.service.ts:488`
- **Problem:** Login, reauthentication, TOTP, and backup-code attempt counters use separate cache reads and writes. Parallel requests can all observe the same counter and overwrite it with the same increment; the earlier limit check is also separate from admitting an attempt. The intended account-level brute-force budget therefore undercounts concurrent attempts, including attempts arriving through different route/IP throttle buckets. Eight concurrent calls to the actual login increment helper produced a counter of one in the in-memory check.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:488
    private async incrementLoginAttempts(lockKey: string): Promise<void> {
      const current = (await this.cacheManager.get<number>(lockKey)) || 0;
      await this.cacheManager.set(lockKey, current + 1, this.LOGIN_LOCKOUT_TTL);
  
  // backend/src/auth/auth.service.ts:420
      if (!isValid) {
        const current = (await this.cacheManager.get<number>(lockKey)) || 0;
        await this.cacheManager.set(
          lockKey,
          current + 1,
          this.REAUTH_LOCKOUT_TTL,
        );
  
  // backend/src/auth/auth.service.ts:1225
          // Track failed backup code attempts separately
          const currentBackup =
            (await this.cacheManager.get<number>(backupLockKey)) || 0;
          await this.cacheManager.set(
            backupLockKey,
            currentBackup + 1,
            this.LOGIN_LOCKOUT_TTL,
          );
  
  // backend/src/auth/auth.service.ts:1236
      if (!isValid) {
        // Track failed TOTP attempts
        const current = (await this.cacheManager.get<number>(tfaLockKey)) || 0;
        await this.cacheManager.set(
          tfaLockKey,
          current + 1,
          this.LOGIN_LOCKOUT_TTL,
        );
        throw new UnauthorizedException('Invalid 2FA code');
  ```

- **Fix:** Use atomic per-account attempt admission/increments with expiry, preferably a single Redis script that checks the limit, updates the counter, and preserves the intended lockout window. Apply one consistent budget to the relevant factor-verification paths instead of relying solely on route-level throttling.

### [HIGH] The reauthentication endpoint does not establish an enforceable sudo session

- **File:** `backend/src/auth/auth.service.ts:440`
- **Problem:** verifyReauth() validates the factor but only returns `{ verified: true }`; it issues no session-bound proof and records no successful reauthentication timestamp. AdminGuard subsequently authorizes solely by role/email and has no freshness check. Accordingly, the claimed server reauthentication gate cannot protect an action relying on this guard: an authenticated administrator can omit `/auth/reauth` entirely. This finding concerns the supplied service/guard contract; sensitive controllers outside the requested scope were not inspected.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:440
      await this.cacheManager.del(lockKey);
      return { verified: true };
    }
  
  // backend/src/auth/guards/admin.guard.ts:38
      // Check both role and email-based admin access
      // Priority: role=admin > email in ADMIN_EMAILS list
      const isAdminByRole =
        user?.role === UserRole.ADMIN || user?.role === 'admin';
      const isAdminByEmail =
        user?.email && ADMIN_EMAILS.includes(user.email.toLowerCase());
  
      if (!isAdminByRole && !isAdminByEmail) {
        throw new ForbiddenException('Admin access required');
      }
  
      return true;
  ```

- **Fix:** On successful reauthentication, create a short-lived, purpose-specific proof bound to the current session and user. Require and validate that proof with a dedicated guard on sensitive server operations, with an explicit expiry and revocation policy. A client-side confirmation response alone cannot enforce the gate.

### [HIGH] Logout reports success even when refresh revocation fails

- **File:** `backend/src/auth/auth.service.ts:596`
- **Problem:** The catch intended to tolerate expired or invalid tokens also catches cache deletion failures. A valid refresh token can remain active after the server returns `Logged out`, while the revocation failure is neither surfaced nor logged. The in-memory check injected a deletion failure and still received a successful logout response.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:596
        if (payload.jti) {
          await this.cacheManager.del(`refresh:${payload.jti}`);
        }
        // Audit log: logout
        this.auditService
          .log({ userId: payload.sub, action: AuditAction.LOGOUT })
          .catch((err) => {
            this.logger.warn(`Failed to update login metadata: ${err.message}`);
          });
      } catch {
        // Token already expired or invalid — still succeed logout
      }
      return { message: 'Logged out' };
  ```

- **Fix:** Limit the tolerated catch to expected JWT validation failures. Treat revocation-storage failures separately, report an operational failure instead of confirmed revocation, and record the failure without logging token contents. Make revocation retryable or durably queued where appropriate.

### [HIGH] Generated backup codes are rejected by the second-factor login DTO

- **File:** `backend/src/auth/dto/two-factor.dto.ts:9`
- **Problem:** Both code-generation methods produce five random bytes as hexadecimal, yielding ten characters. TwoFactorLoginDto permits only six through eight characters. With DTO validation enabled, every server-generated backup code is rejected before verifyTwoFactorLogin() runs, locking users out of the intended recovery path when their authenticator is unavailable. This mismatch was confirmed with the installed class-validator.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:1100
      // Generate backup codes using CSPRNG
      const plainBackupCodes: string[] = [];
      for (let i = 0; i < 8; i++) {
        plainBackupCodes.push(randomBytes(5).toString('hex').toUpperCase());
      }
  
  // backend/src/auth/auth.service.ts:1285
      const plainBackupCodes: string[] = [];
      for (let i = 0; i < 8; i++) {
        plainBackupCodes.push(randomBytes(5).toString('hex').toUpperCase());
      }
  
  // backend/src/auth/dto/two-factor.dto.ts:9
  export class TwoFactorLoginDto {
    @IsString()
    @Length(6, 8) // 6 for TOTP, 8 for backup code
    code: string;
  }
  ```

- **Fix:** Define the recovery-code format once and reuse it in generation and validation. Accept exactly a six-digit TOTP or the actual ten-character hexadecimal backup format, rather than an arbitrary length range.

### [HIGH] Apple browser OAuth has incompatible routing, key configuration, and identity mapping

- **File:** `backend/src/auth/strategies/apple.strategy.ts:26`
- **Problem:** Three independent blockers prevent this browser flow from completing correctly. The installed passport-apple strategy requests `response_mode=form_post`, but the controller exposes only GET for the callback. The strategy passes `key`, whereas passport-apple expects `privateKeyString` or `privateKeyLocation`; a synthetic exchange using these current option names failed with a missing signing-key error. Finally, validate() assumes `profile.id/email/name`, while the provider identity must be obtained from the ID token supplied in the OAuth token-response parameters; the default OAuth profile is empty. Running this class with the installed Passport wrapper and a synthetic token response produced a user object with no providerId or email. These contracts are documented by [passport-apple](https://github.com/ananay/passport-apple) and its [strategy implementation](https://raw.githubusercontent.com/ananay/passport-apple/master/src/strategy.js).
- **Evidence:**

  ```ts
  // backend/src/auth/auth.controller.ts:353
    @Get('apple/callback')
    @UseGuards(AppleAuthGuard)
    async appleAuthCallback(
      @Req() req: Request & { user: OAuthUserData; session: any },
      @Res() res: Response,
    ) {
      const platform = this.extractAndVerifyOAuthState(req);
      const code = await this.authService.createOAuthTempCode(req.user);
  
  // backend/src/auth/strategies/apple.strategy.ts:26
        key:
          configService.get<string>('oauth.apple.privateKey') ||
          'placeholder-key',
        callbackURL: configService.get<string>('oauth.apple.callbackUrl')!,
        scope: ['email', 'name'],
        passReqToCallback: false,
      });
  
  // backend/src/auth/strategies/apple.strategy.ts:35
    validate(
      _accessToken: string,
      refreshToken: string,
      profile: AppleProfile,
      done: VerifyCallback,
    ): void {
      const { id, email, name } = profile;
  
      const user = {
        providerId: id,
        email: email,
        name: name ? `${name.firstName} ${name.lastName}` : 'Apple User',
        profileImage: null,
        provider: 'APPLE' as const,
  ```

- **Fix:** Add the form-POST callback handling required by Apple, including body parsing and secure transaction-state validation. Supply the private key through the supported option. Configure the Nest/Passport callback arity to receive the ID-token parameters, verify the token claims, map `sub` to providerId, and obtain the first-login name from Apple's documented profile payload.

### [HIGH] JWT principals omit the database role and retain a stale email claim

- **File:** `backend/src/auth/strategies/jwt.strategy.ts:29`
- **Problem:** JwtStrategy loads the current user but returns no role. AdminGuard relies on `request.user.role` for database-based administrators, so an administrator whose email is not in ADMIN_EMAILS is denied despite the advertised role-based fallback. The same principal takes email from the JWT rather than the freshly loaded user; refreshToken() also reissues that stale email claim. If an account email changes, email-based authorization can continue using the old identity. An in-memory strategy-to-guard check denied a database-role administrator.
- **Evidence:**

  ```ts
  // backend/src/auth/strategies/jwt.strategy.ts:25
      const user = await this.usersService.findByIdOrNull(payload.sub);
      if (!user) {
        throw new UnauthorizedException('User not found');
      }
      return {
        userId: payload.sub,
        email: payload.email,
        isEmailVerified: user.isEmailVerified,
        // V112 fix #3: propagate scope so PendingVerificationGuard / normal
        // auth guards can distinguish resume tokens from full access tokens.
        scope: payload.scope,
      };
  
  // backend/src/auth/guards/admin.guard.ts:40
      const isAdminByRole =
        user?.role === UserRole.ADMIN || user?.role === 'admin';
      const isAdminByEmail =
        user?.email && ADMIN_EMAILS.includes(user.email.toLowerCase());
  
      if (!isAdminByRole && !isAdminByEmail) {
        throw new ForbiddenException('Admin access required');
  
  // backend/src/auth/auth.service.ts:561
        // Get user to include in response
        const user = await this.usersService.findById(payload.sub);
  
        // A successful refresh means the session is active — record it so the
        // admin "이용자 현황" list reflects recent access, not just last full login.
        this.updateActivityMetadata(user.id, userAgent);
  
        // Generate new tokens (with new jti)
        const tokens = await this.generateTokens(payload.sub, payload.email);
  ```

- **Fix:** Build the authorization principal from the current database identity, including role and current email, and define its type explicitly. Reissue tokens using the current user's email. Keep privilege decisions tied to authoritative current state rather than a potentially stale contact-address claim.

### [HIGH] Password reset accepts passwords that login always rejects

- **File:** `backend/src/auth/dto/reset-password.dto.ts:8`
- **Problem:** ResetPasswordDto has no upper bound on newPassword, while LoginDto caps passwords at 200 characters. resetPassword() forwards the accepted value directly to the password-reset operation. A 201-character password containing a letter and digit passes the reset DTO but fails the login DTO, so the auth layer can accept a reset that cannot subsequently be used to sign in. The DTO incompatibility was reproduced with class-validator; persistence/hashing behavior outside this directory was not reviewed.
- **Evidence:**

  ```ts
  // backend/src/auth/dto/reset-password.dto.ts:8
    @IsString()
    @MinLength(8, { message: 'Password must be at least 8 characters long' })
    @Matches(/(?=.*[A-Za-z])(?=.*\d)/, {
      message: 'Password must contain at least one letter and one number',
    })
    @IsNotEmpty()
    newPassword: string;
  
  // backend/src/auth/dto/login.dto.ts:9
    @IsString()
    @IsNotEmpty()
    @MaxLength(200)
    password: string;
  
  // backend/src/auth/auth.service.ts:1049
      const user = await this.usersService.resetPassword(
        token,
        newPassword,
        lang,
      );
  ```

- **Fix:** Share a consistent password-length policy across registration, reset, login, and reauthentication, and reject unsupported passwords before storing them. Ensure the limit also matches the password-hashing implementation's actual supported input semantics.

### [HIGH] Refresh infrastructure errors are disguised as invalid credentials after consuming the token

- **File:** `backend/src/auth/auth.service.ts:582`
- **Problem:** refreshToken() catches every non-UnauthorizedException and converts it into `401 Invalid refresh token`, including cache failures, database outages, and token-generation/storage failures. The old refresh entry has already been deleted before loading the user or storing the replacement. A transient downstream failure can therefore consume a valid session, return a misleading credential error, and prevent a normal retry; no operational error is logged here.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:528
            // Invalidate old refresh token (one-time use)
            await this.cacheManager.del(`refresh:${payload.jti}`);
  
  // backend/src/auth/auth.service.ts:561
        // Get user to include in response
        const user = await this.usersService.findById(payload.sub);
  
        // A successful refresh means the session is active — record it so the
        // admin "이용자 현황" list reflects recent access, not just last full login.
        this.updateActivityMetadata(user.id, userAgent);
  
        // Generate new tokens (with new jti)
        const tokens = await this.generateTokens(payload.sub, payload.email);
  
  // backend/src/auth/auth.service.ts:582
      } catch (error) {
        if (error instanceof UnauthorizedException) throw error;
        throw new UnauthorizedException('Invalid refresh token');
      }
  
  // backend/src/auth/auth.service.ts:1325
      // Store refresh token jti in Redis for rotation tracking
      const ttlMs = this.parseDurationToMs(refreshExpiresIn);
      await this.cacheManager.set(`refresh:${jti}`, userId, ttlMs);
  ```

- **Fix:** Catch and translate only expected token-validation errors; propagate or explicitly classify infrastructure failures as retryable server errors with appropriate logging. Design rotation as an atomic or idempotent session-state transition so a failure after claiming the old token cannot silently strand the session. Coordinate this with the atomic replay fix above.

### [MEDIUM] Optional JWT authentication leaks restricted identities and suppresses operational failures

- **File:** `backend/src/auth/guards/optional-jwt-auth.guard.ts:25`
- **Problem:** This guard bypasses JwtAuthGuard's pending-verification restriction and returns any JwtStrategy principal as an authenticated user. A registration resume token can therefore populate request.user on routes using OptionalJwtAuthGuard even though it is intended only for email verification. The guard also ignores every `_err`, converting database/strategy failures into anonymous success. The downstream impact depends on the consuming routes, which are outside scope; the inconsistent boundary and silent downgrade are directly observable in this guard.
- **Evidence:**

  ```ts
  // backend/src/auth/guards/optional-jwt-auth.guard.ts:25
    handleRequest<TUser = any>(
      _err: any,
      user: any,
      _info: any,
      _context: ExecutionContext,
    ): TUser {
      // 에러가 있어도 무시하고 null 반환 (요청 계속 진행)
      // 사용자가 있으면 사용자 반환, 없으면 null
      return (user || null) as TUser;
  
  // backend/src/auth/guards/jwt-auth.guard.ts:19
      const scope = (user as { scope?: string }).scope;
      if (scope === JWT_SCOPE_PENDING_VERIFICATION) {
        throw new UnauthorizedException(
          'Pending-verification token cannot access this endpoint',
        );
      }
      return user;
  ```

- **Fix:** Apply the same access-token purpose validation to optional authentication before returning an identity. Permit anonymity for missing or intentionally tolerated invalid credentials, but propagate unexpected infrastructure errors rather than silently dropping authenticated identity.

### [MEDIUM] Successful TOTP challenges can be replayed within the accepted time step

- **File:** `backend/src/auth/auth.service.ts:1183`
- **Problem:** TOTP verification checks only the code and secret. No successful time step is recorded or atomically consumed, and the 2FA-pending JWT itself has no one-use challenge record. The same valid temporary token/code pair can mint multiple sessions within the accepted time step, and the same TOTP can be reused for reauthentication or factor-management operations. The installed otplib accepted the same code twice in the in-memory check. Its verification API supports replay protection through a previously accepted time step; see [otplib verification options](https://otplib.yeojz.dev/api/otplib/type-aliases/OTPVerifyFunctionalOptions.html).
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:462
      // TOTP first (verifySync throws on non-numeric input — e.g. a backup code).
      try {
        if (verifySync({ token: code, secret: user.twoFactorSecret }).valid) {
          return true;
  
  // backend/src/auth/auth.service.ts:1183
      try {
        const totpResult = verifySync({
          token: code,
          secret: user.twoFactorSecret!,
        });
        isValid = totpResult.valid;
  
  // backend/src/auth/auth.service.ts:1247
      // Success — reset 2FA attempt counter
      await this.cacheManager.del(tfaLockKey);
  
      // Update last login timestamp + platform
      this.updateLoginMetadata(user.id, userAgent);
  
      const tokens = await this.generateTokens(user.id, user.email || '');
  ```

- **Fix:** Atomically persist the last accepted TOTP time step and reject reuse where a fresh factor is required. Give login challenges a unique identifier and consume them on successful completion. Apply the replay policy consistently across login, reauthentication, enable/disable, and backup regeneration.

### [MEDIUM] Several authentication inputs bypass runtime shape validation

- **File:** `backend/src/auth/auth.controller.ts:186`
- **Problem:** The inline `{ code: string }` verification body is erased at runtime and has no class-validator DTO, so the auth controller does not enforce a six-digit string. ResendVerificationDto uses only IsNotEmpty, which accepts objects and numbers rather than requiring an email. VerifyTwoFactorDto accepts any six-character string; alphabetic input reaches uncaught verifySync calls in enableTwoFactor(), disableTwoFactor(), and regenerateBackupCodes(). The in-memory checks accepted an object as the resend email and produced non-HTTP library exceptions for a six-letter 2FA code in all three methods.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.controller.ts:184
    async verifyEmailCode(
      @Req() req: Request,
      @Body() body: { code: string },
      @Headers('accept-language') acceptLanguage?: string,
  
  // backend/src/auth/dto/verify-email.dto.ts:9
  export class ResendVerificationDto {
    @IsNotEmpty()
    email: string;
  }
  
  // backend/src/auth/dto/two-factor.dto.ts:3
  export class VerifyTwoFactorDto {
    @IsString()
    @Length(6, 6)
    code: string;
  }
  
  // backend/src/auth/auth.service.ts:1127
      const result = verifySync({
        token: code,
        secret: user.twoFactorSecret!,
      });
  
      if (!result.valid) {
        throw new UnauthorizedException('Invalid 2FA code');
  ```

- **Fix:** Use a concrete email-code DTO with exact numeric format validation. Add IsString, IsEmail, and a length bound to resend email. Validate management TOTP inputs as exactly six ASCII digits and map expected OTP-validation errors to a controlled 400/401 response; keep backup-code validation separate.

### [MEDIUM] TOTP verification has no allowance for boundary-crossing latency or clock skew

- **File:** `backend/src/auth/auth.service.ts:1091`
- **Problem:** Every verifySync call omits epochTolerance. In the installed otplib API the default is zero, accepting only the current time step. A code generated at second 29 and verified one second later is rejected even though it was just displayed; this was reproduced in memory. Repeated boundary/skew failures also consume login lockout budgets. This is an availability/correctness issue, not an excessive acceptance-window issue. See [otplib's documented default](https://otplib.yeojz.dev/api/otplib/type-aliases/OTPVerifyFunctionalOptions.html).
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:1091
      const result = verifySync({
        token: code,
        secret: user.twoFactorSecret,
      });
  
  // backend/src/auth/auth.service.ts:1184
        const totpResult = verifySync({
          token: code,
          secret: user.twoFactorSecret!,
        });
  ```

- **Fix:** Define a small, explicit tolerance policy in seconds, such as one previous 30-second step when appropriate, and reuse it across all verification paths. Combine tolerance with atomic replay prevention rather than widening acceptance without recording consumed steps. No milliseconds-versus-seconds epoch override was found in scope.

### [MEDIUM] Cached premium access can survive the actual subscription expiry

- **File:** `backend/src/auth/guards/premium.guard.ts:30`
- **Problem:** A positive cached value returns true without an expiry check. The cache always lasts five minutes, even when the database subscription expires sooner. A request immediately before expiry can therefore authorize premium operations for almost five minutes after the paid entitlement ends. This follows directly from the TTL calculation and does not depend on any external cancellation-invalidation behavior.
- **Evidence:**

  ```ts
  // backend/src/auth/guards/premium.guard.ts:13
  const PREMIUM_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
  
  // backend/src/auth/guards/premium.guard.ts:30
      // Check Redis cache
      const cached = await this.cacheManager.get<string>(`premium:${userId}`);
      if (cached === 'true') return true;
      if (cached === 'false') {
        throw new ForbiddenException('Premium subscription required');
  
  // backend/src/auth/guards/premium.guard.ts:43
      const isPremium =
        user?.subscriptionTier === SubscriptionTier.PREMIUM &&
        (!user.subscriptionExpiresAt ||
          new Date(user.subscriptionExpiresAt) > new Date());
  
      // Cache result
      await this.cacheManager.set(
        `premium:${userId}`,
        isPremium ? 'true' : 'false',
        PREMIUM_CACHE_TTL,
      );
  ```

- **Fix:** Cap a positive cache entry's TTL at the remaining entitlement lifetime, or cache the expiry timestamp and compare it on every request. Retain explicit invalidation for subscription changes.

### [MEDIUM] Security audit failures are silently discarded

- **File:** `backend/src/auth/auth.service.ts:240`
- **Problem:** Failed-login, failed-reauthentication, and successful-password-reset audit writes end in empty catches. If audit persistence fails, these security events disappear without a warning, metric, or retry, reducing the ability to detect attacks and investigate account recovery. This differs from the intentional metadata fire-and-forget helpers, which at least log their failures.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:240
        this.auditService
          .log({
            action: AuditAction.LOGIN_FAILED,
            metadata: { reason: 'user_not_found' },
          })
          .catch(() => {});
  
  // backend/src/auth/auth.service.ts:427
        this.auditService
          .log({
            userId,
            action: AuditAction.LOGIN_FAILED,
            metadata: { reason: `reauth_invalid_${method}` },
          })
          .catch(() => {});
  
  // backend/src/auth/auth.service.ts:1054
      if (user?.id) {
        this.auditService
          .log({ userId: user.id, action: AuditAction.PASSWORD_RESET })
          .catch(() => {});
  ```

- **Fix:** Keep any deliberate nonblocking behavior, but handle audit failures through a shared monitored path with structured error logging and a retry/durable delivery mechanism appropriate to security events. Avoid logging raw credentials or tokens.

### [MEDIUM] Oversized service methods and duplicated security logic obscure authentication boundaries

- **File:** `backend/src/auth/auth.service.ts:73`
- **Problem:** AuthService is 1,404 lines, exceeding the requested 800-line threshold. Syntax-tree measurement found seven methods above 50 lines: register (87), login (123), verifyReauth (65), refreshToken (89), oauthLogin (106), verifyAppleIdentityToken (68), and verifyTwoFactorLogin (121), counting declaration through closing brace. OAuth state generation/parsing is duplicated across three guards; backup generation and TOTP/backup verification are also repeated. The separate login/OAuth paths and inconsistent recovery-code validation already demonstrate how this duplication permits security behavior to drift.
- **Evidence:**

  ```ts
  // backend/src/auth/auth.service.ts:72
  @Injectable()
  export class AuthService {
    private readonly logger = new Logger(AuthService.name);
  
    constructor(
      private readonly usersService: UsersService,
      private readonly jwtService: JwtService,
      private readonly configService: ConfigService,
      private readonly emailService: EmailService,
      private readonly auditService: AuditService,
      @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    ) {}
  
  // backend/src/auth/guards/google-auth.guard.ts:34
        const nonce = randomBytes(16).toString('hex');
        if (!request.session) request.session = {} as any;
        request.session['oauth_nonce'] = {
          value: nonce,
          expiresAt: Date.now() + 5 * 60 * 1000,
        };
        const payload = JSON.stringify({ nonce, platform });
        return { state: Buffer.from(payload).toString('base64url') };
  
  // backend/src/auth/guards/apple-auth.guard.ts:29
        const nonce = randomBytes(16).toString('hex');
        if (!request.session) request.session = {} as any;
        request.session['oauth_nonce'] = {
          value: nonce,
          expiresAt: Date.now() + 5 * 60 * 1000,
        };
        const payload = JSON.stringify({ nonce, platform });
        return { state: Buffer.from(payload).toString('base64url') };
  
  // backend/src/auth/auth.service.ts:1100
      // Generate backup codes using CSPRNG
      const plainBackupCodes: string[] = [];
      for (let i = 0; i < 8; i++) {
        plainBackupCodes.push(randomBytes(5).toString('hex').toUpperCase());
      }
  
      // Store hashed codes (SHA-256 + userId as salt) to protect against DB leaks
      const hashedCodes = plainBackupCodes.map((code) =>
        this.hashBackupCode(code, userId),
      );
  
  // backend/src/auth/auth.service.ts:1285
      const plainBackupCodes: string[] = [];
      for (let i = 0; i < 8; i++) {
        plainBackupCodes.push(randomBytes(5).toString('hex').toUpperCase());
      }
  
      // Store hashed codes
      const hashedCodes = plainBackupCodes.map((code) =>
        this.hashBackupCode(code, userId),
      );
  ```

- **Fix:** Extract cohesive components for token/session lifecycle, OAuth transactions, second-factor verification/recovery, and account-registration orchestration. Share token-purpose decisions, backup-code format/constants, and factor-validation policy. Keep externally visible authentication invariants centralized and break long orchestration methods into named steps without changing behavior until the security fixes are verified.

**Clean areas:** JwtStrategy uses `findByIdOrNull` before its unauthorized check, avoiding the dead `findById`/404 guard pattern called out in the request. Normal JwtAuthGuard and PendingVerificationGuard explicitly separate email-verification resume scope. Refresh and access signing use separate configured secret names; native Apple verification pins RS256 and the Apple issuer and supplies the configured audience, while Google uses its verification library. Nonces, temporary OAuth codes, and backup codes use cryptographic randomness, and backup codes are hashed before persistence. OAuth redirects carry short-lived exchange codes rather than access/refresh tokens. Profile responses explicitly select public/account fields, and the metadata fire-and-forget helpers attach logging catches. No live signing secret or private key is hardcoded in the reviewed directory. No entities or migrations reside within this review scope, so their schema/transaction guarantees were not certified.

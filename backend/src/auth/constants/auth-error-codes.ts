/**
 * Discriminated error codes for auth flow responses (V112 fix #3).
 *
 * Backend throws HttpException with `{ code, message }` body so the frontend
 * can branch on a stable machine-readable field instead of parsing i18n strings.
 */
export const AUTH_ERROR_CODES = {
  EMAIL_EXISTS: 'EMAIL_EXISTS',
  EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
  EMAIL_DOMAIN_UNDELIVERABLE: 'EMAIL_DOMAIN_UNDELIVERABLE',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  PASSWORD_CHANGED: 'PASSWORD_CHANGED',
  REFRESH_REVOKED: 'REFRESH_REVOKED',
  ACCOUNT_DELETED: 'ACCOUNT_DELETED',
  TWO_FACTOR_REQUIRED: 'TWO_FACTOR_REQUIRED',
  INVALID_TWO_FACTOR: 'INVALID_TWO_FACTOR',
  // Re-authentication: a social account with no 2FA has no factor to challenge.
  // The client nudges the user to enable 2FA, then lets them through (admin APIs
  // stay gated by AdminGuard). Supersedes the password-only REAUTH_NO_PASSWORD.
  REAUTH_SETUP_2FA: 'REAUTH_SETUP_2FA',
} as const;

export type AuthErrorCode =
  (typeof AUTH_ERROR_CODES)[keyof typeof AUTH_ERROR_CODES];

/**
 * JWT scope field for tokens issued during email verification flow.
 * A token with this scope is only accepted by PendingVerificationGuard
 * (send-verification-code, verify-email-code). All other authenticated
 * endpoints reject it via JwtStrategy / EmailVerifiedGuard.
 */
export const JWT_SCOPE_PENDING_VERIFICATION = 'pending_verification';

/**
 * Unified `purpose` claim for every JWT signed with `jwt.secret` (access,
 * 2FA challenge, email-verification resume). It is the single source of truth
 * for what a token may be used for; guards enforce it with a default-deny
 * allowlist so a token minted for one purpose cannot unlock another boundary.
 *
 * Back-compat: a token with NO `purpose` claim (every access token issued
 * before this change) is treated as ACCESS — see JwtStrategy. Refresh tokens
 * use a separate secret (`jwt.refreshSecret`) and are not part of this scheme.
 *
 * PENDING_VERIFICATION keeps the same string value as
 * JWT_SCOPE_PENDING_VERIFICATION so the two markers stay interchangeable
 * during the transition.
 */
export const JWT_PURPOSE = {
  ACCESS: 'access',
  TWO_FACTOR_CHALLENGE: '2fa_challenge',
  PENDING_VERIFICATION: 'pending_verification',
} as const;

export type JwtPurpose = (typeof JWT_PURPOSE)[keyof typeof JWT_PURPOSE];

/**
 * Regression test for the CRITICAL 2FA-bypass + OptionalJwt identity-leak fix.
 *
 * Root cause (pre-fix): a 2FA-pending token (type: '2fa-pending') signed with
 * jwt.secret was accepted as a full access token by JwtAuthGuard, and any
 * principal was returned by OptionalJwtAuthGuard. These assert the purpose
 * allowlist closes both.
 *
 * JwtStrategy maps a principal's purpose; here we feed the guards the already-
 * resolved principal shapes JwtStrategy would produce.
 */
import { UnauthorizedException } from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard';
import { OptionalJwtAuthGuard } from './optional-jwt-auth.guard';

const access = { userId: 'u1', email: 'a@b.c', purpose: 'access' };
const challenge = { userId: 'u1', email: 'a@b.c', purpose: '2fa_challenge' };
const pending = { userId: 'u1', email: 'a@b.c', purpose: 'pending_verification' };
const legacy = { userId: 'u1', email: 'a@b.c' }; // no purpose → treated as access upstream

describe('JwtAuthGuard — purpose allowlist (default-deny)', () => {
  const guard = new JwtAuthGuard();
  const call = (user: any) => guard.handleRequest(null, user, null);

  it('accepts a full ACCESS token', () => {
    expect(call(access)).toBe(access);
  });

  it('REJECTS a 2FA-challenge token (the CRITICAL bypass)', () => {
    expect(() => call(challenge)).toThrow(UnauthorizedException);
  });

  it('rejects a pending-verification token', () => {
    expect(() => call(pending)).toThrow(UnauthorizedException);
  });

  it('rejects a principal with no purpose (strategy always sets one)', () => {
    // JwtStrategy always resolves a purpose; a principal missing it is not a
    // valid access token and must be denied.
    expect(() => call(legacy)).toThrow(UnauthorizedException);
  });

  it('rejects when passport provides no user', () => {
    expect(() => call(false)).toThrow(UnauthorizedException);
  });
});

describe('OptionalJwtAuthGuard — purpose allowlist (anonymize non-access)', () => {
  const guard = new OptionalJwtAuthGuard();
  const call = (user: any) => guard.handleRequest(null, user, null, {} as any);

  it('returns the principal for a full ACCESS token', () => {
    expect(call(access)).toBe(access);
  });

  it('anonymizes (null) a 2FA-challenge token instead of leaking identity', () => {
    expect(call(challenge)).toBeNull();
  });

  it('anonymizes a pending-verification token', () => {
    expect(call(pending)).toBeNull();
  });

  it('stays anonymous when there is no token', () => {
    expect(call(null)).toBeNull();
  });
});

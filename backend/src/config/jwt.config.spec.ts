/**
 * jwt.config production-secret validation (code-review batch 7).
 * Presence-only truthiness previously accepted a single space or the published
 * dev placeholder as a production JWT secret.
 */
import jwtConfig from './jwt.config';

const ORIG = { ...process.env };

function withEnv(env: Record<string, string | undefined>, fn: () => void) {
  process.env = { ...ORIG, ...env } as NodeJS.ProcessEnv;
  try {
    fn();
  } finally {
    process.env = { ...ORIG };
  }
}

describe('jwt.config production secret validation', () => {
  const strong = 'a-sufficiently-long-production-secret-123';
  const strong2 = 'another-sufficiently-long-secret-456';

  it('rejects blank/whitespace secret in production', () => {
    withEnv(
      {
        NODE_ENV: 'production',
        JWT_SECRET: '   ',
        JWT_REFRESH_SECRET: strong2,
      },
      () => expect(() => jwtConfig()).toThrow(/JWT_SECRET/),
    );
  });

  it('rejects the known dev placeholder in production', () => {
    withEnv(
      {
        NODE_ENV: 'production',
        JWT_SECRET: 'dev-secret-key',
        JWT_REFRESH_SECRET: strong2,
      },
      () => expect(() => jwtConfig()).toThrow(/placeholder/),
    );
  });

  it('rejects too-short secret in production', () => {
    withEnv(
      { NODE_ENV: 'production', JWT_SECRET: 'short', JWT_REFRESH_SECRET: strong2 },
      () => expect(() => jwtConfig()).toThrow(/16 characters/),
    );
  });

  it('accepts strong distinct secrets in production', () => {
    withEnv(
      {
        NODE_ENV: 'production',
        JWT_SECRET: strong,
        JWT_REFRESH_SECRET: strong2,
      },
      () => {
        const cfg = jwtConfig();
        expect(cfg.secret).toBe(strong);
        expect(cfg.refreshSecret).toBe(strong2);
      },
    );
  });

  it('allows dev fallback when not production', () => {
    withEnv(
      { NODE_ENV: 'development', JWT_SECRET: undefined },
      () => expect(() => jwtConfig()).not.toThrow(),
    );
  });
});

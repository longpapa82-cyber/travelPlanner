import { registerAs } from '@nestjs/config';
import { Logger } from '@nestjs/common';

const logger = new Logger('JwtConfig');

// Known development placeholders — must never be accepted as production keys.
const DEV_SECRET_PLACEHOLDERS = new Set(['dev-secret-key', 'dev-refresh-secret']);
const MIN_PROD_SECRET_LEN = 16;

function assertProdSecret(name: string, value: string | undefined): void {
  const v = (value ?? '').trim();
  if (!v) {
    throw new Error(`${name} must be set (non-empty) in production`);
  }
  if (DEV_SECRET_PLACEHOLDERS.has(v)) {
    throw new Error(`${name} must not use the known development placeholder`);
  }
  if (v.length < MIN_PROD_SECRET_LEN) {
    throw new Error(
      `${name} must be at least ${MIN_PROD_SECRET_LEN} characters in production`,
    );
  }
}

export default registerAs('jwt', () => {
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    // Presence-only truthiness let a single space or the published dev default
    // through. Require a non-blank, sufficiently long, non-placeholder secret.
    assertProdSecret('JWT_SECRET', process.env.JWT_SECRET);
    assertProdSecret('JWT_REFRESH_SECRET', process.env.JWT_REFRESH_SECRET);
  }

  if (!isProd && !process.env.JWT_SECRET) {
    logger.warn(
      'Using dev fallback JWT_SECRET — set JWT_SECRET env var for production',
    );
  }

  return {
    secret: process.env.JWT_SECRET || 'dev-secret-key',
    expiresIn: process.env.JWT_EXPIRATION || '15m',
    refreshSecret: process.env.JWT_REFRESH_SECRET || 'dev-refresh-secret',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRATION || '30d',
  };
});

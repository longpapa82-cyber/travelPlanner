import { DataSource } from 'typeorm';
import * as dotenv from 'dotenv';
import * as fs from 'fs';

dotenv.config();

/**
 * Build SSL options matching the runtime database.config.ts, so CLI migrations
 * do NOT connect over unverified TLS (the old `{ rejectUnauthorized: false }`
 * default exposed high-privilege schema operations to MITM). Verification is
 * ON by default; honors DB_SSL_CA and an explicit DB_SSL_REJECT_UNAUTHORIZED
 * opt-out, with DB_SSL=false as the local escape hatch.
 */
function buildMigrationSsl():
  | false
  | { rejectUnauthorized: boolean; ca?: string } {
  if (process.env.DB_SSL === 'false') return false;
  if (process.env.DB_SSL !== 'true' && process.env.NODE_ENV !== 'production') {
    return false;
  }
  const ssl: { rejectUnauthorized: boolean; ca?: string } = {
    rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
  };
  if (process.env.DB_SSL_CA) {
    ssl.ca = fs.readFileSync(process.env.DB_SSL_CA, 'utf8');
  }
  return ssl;
}

/**
 * Standalone DataSource for TypeORM CLI (migrations).
 * Used by: npm run migration:generate, migration:run, migration:revert
 *
 * This file is separate from NestJS's TypeOrmModule config because
 * the CLI needs a direct DataSource instance, not a NestJS module.
 */
export default new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  username: process.env.DB_USERNAME || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  database: process.env.DB_DATABASE || 'travelplanner',
  entities: [__dirname + '/../**/*.entity{.ts,.js}'],
  migrations: [__dirname + '/../migrations/*{.ts,.js}'],
  ssl: buildMigrationSsl(),
});

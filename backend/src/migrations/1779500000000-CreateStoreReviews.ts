import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates `store_reviews` — App Store / Google Play 리뷰 축적 테이블.
 *
 * StoreReviewsService(ASC 수집 cron)가 upsert 하고, aiSoftSale 관리 시스템이
 * admin 엔드포인트(reviews/stats·reviews)로 조회한다. 응답 키는 Supabase 소스들의
 * RPC(admin_reviews_stats/list)와 1:1 동형 → 관리 normalize 100% 재사용.
 *
 * Production 은 synchronize=false + migrationsRun=true (database.config.ts) 이므로
 * 엔티티만으론 테이블이 안 생긴다 → 이 마이그레이션이 유일 생성 경로.
 * 멱등(IF NOT EXISTS) — 재실행 안전. camelCase 컬럼명은 Postgres 폴딩 방지로
 * 큰따옴표 필수(error_logs "createdAt" 과 동일).
 */
export class CreateStoreReviews1779500000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "store_reviews" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "platform" varchar(16) NOT NULL,
        "storeReviewId" varchar(128) NOT NULL,
        "rating" int NOT NULL,
        "title" text,
        "body" text NOT NULL DEFAULT '',
        "author" text,
        "territory" varchar(8),
        "appVersion" varchar(32),
        "reviewCreatedAt" timestamptz NOT NULL,
        "reviewUpdatedAt" timestamptz,
        "developerReply" text,
        "replyUpdatedAt" timestamptz,
        "raw" jsonb,
        "fetchedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_store_reviews_platform_storeReviewId" UNIQUE ("platform", "storeReviewId")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_store_reviews_created" ON "store_reviews" ("reviewCreatedAt" DESC)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "store_reviews"`);
  }
}

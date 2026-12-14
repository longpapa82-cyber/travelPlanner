import { Entity, PrimaryGeneratedColumn, Column, Index, Unique } from 'typeorm';

/**
 * 스토어 리뷰(App Store / Google Play) 1건. 수집 서비스(StoreReviewsService)가
 * Apple ASC API에서 당겨와 upsert 한다. aiSoftSale 관리 시스템이 admin 엔드포인트로 조회.
 *
 * 🔴 ASC customerReviews는 appVersion·territory·reviewUpdatedAt 을 주지 않으므로
 *    iOS 수집 시 해당 컬럼은 정상적으로 null 이다(데이터 누락 아님).
 * 🔴 (platform, storeReviewId) 유니크 — 재수집 시 upsert 충돌 키.
 * 🔴🔴 nullable 유니언 컬럼(platform/storeReviewId/territory/appVersion)은 `type` 명시 필수.
 *    생략하면 TypeORM이 유니언을 Object 로 추론 → DataSource.initialize() 부팅 크래시
 *    (nest build 로는 못 잡음·런타임 엔티티 검증). myBaby 첫 배포 실패 교훈.
 */
@Entity('store_reviews')
@Unique(['platform', 'storeReviewId'])
@Index(['reviewCreatedAt'])
export class StoreReview {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 16 })
  platform: 'appstore' | 'googleplay';

  @Column({ type: 'varchar', length: 128 })
  storeReviewId: string;

  @Column({ type: 'int' })
  rating: number; // 1-5

  @Column({ type: 'text', nullable: true })
  title: string | null;

  @Column({ type: 'text', default: '' })
  body: string;

  @Column({ type: 'text', nullable: true })
  author: string | null;

  @Column({ type: 'varchar', length: 8, nullable: true })
  territory: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  appVersion: string | null;

  @Column({ type: 'timestamptz' })
  reviewCreatedAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  reviewUpdatedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  developerReply: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  replyUpdatedAt: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  raw: unknown;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  fetchedAt: Date;
}

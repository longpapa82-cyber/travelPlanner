import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'node:crypto';
import { StoreReview } from './entities/store-review.entity';

/**
 * 스토어 리뷰 수집/조회 서비스.
 *
 * 수집: Apple App Store Connect API(`customerReviews`)를 ES256 JWT로 호출해 최근 리뷰를
 *   가져와 store_reviews 테이블에 upsert 한다. (ASC는 최근 ~7일만 반환 → cron 주기 축적.)
 * 조회: aiSoftSale 관리 시스템이 admin 엔드포인트(stats/list)로 당겨간다. 응답 키는
 *   Supabase 소스들의 RPC(admin_reviews_stats/list)와 1:1 동형 → 관리 normalize 재사용.
 *
 * 🔴 myPet Edge(Deno, collect-store-reviews)를 Node.js로 포팅한 myBaby 서비스와 동일.
 *    서명은 Web Crypto가 아니라 node:crypto createSign + dsaEncoding 'ieee-p1363'
 *    (Apple이 요구하는 JWS r‖s 포맷·DER이면 401). ASC env만 myTravel 앱 것으로 다름
 *    (ASC_APP_ID=6766147060). 키·이슈어는 같은 팀이라 공용.
 */
interface ReviewRow {
  platform: 'appstore' | 'googleplay';
  storeReviewId: string;
  rating: number;
  title: string | null;
  body: string;
  author: string | null;
  territory: string | null;
  appVersion: string | null;
  reviewCreatedAt: Date;
  reviewUpdatedAt: Date | null;
  developerReply: string | null;
  replyUpdatedAt: Date | null;
  raw: unknown;
}

interface ListQuery {
  platform?: string;
  minRating?: number;
  limit: number;
  offset: number;
}

@Injectable()
export class StoreReviewsService {
  private readonly logger = new Logger(StoreReviewsService.name);

  constructor(
    @InjectRepository(StoreReview)
    private readonly repo: Repository<StoreReview>,
    private readonly config: ConfigService,
  ) {}

  // ── cron: 매일 새벽 2시 (일 1회로 7일 창 커버·ASC 예산 안전) ──
  @Cron('0 2 * * *')
  async scheduledCollect(): Promise<void> {
    try {
      const r = await this.collectStoreReviews();
      this.logger.log(`store-reviews cron: ${JSON.stringify(r)}`);
    } catch (e) {
      this.logger.error(`store-reviews cron failed: ${(e as Error).message}`);
    }
  }

  /** 수집 실행(수동 트리거/cron 공용). ASC 미설정이면 skip. */
  async collectStoreReviews(): Promise<{ ios: number; upserted: number }> {
    const p8 = this.config.get<string>('ASC_P8');
    const keyId = this.config.get<string>('ASC_KEY_ID');
    const issuer = this.config.get<string>('ASC_ISSUER_ID');
    const appId = this.config.get<string>('ASC_APP_ID');
    if (!p8 || !keyId || !issuer || !appId) {
      this.logger.warn('store-reviews: ASC env not configured — skip');
      return { ios: 0, upserted: 0 };
    }
    const rows = await this.collectAppStore(p8, keyId, issuer, appId);
    await this.upsertRows(rows);
    return { ios: rows.length, upserted: rows.length };
  }

  // ── ES256 JWT (TTL < 20분 — Apple이 초과 시 거부) ──
  private ascJwt(p8: string, keyId: string, issuer: string): string {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
    const payload = {
      iss: issuer,
      iat: now,
      exp: now + 15 * 60,
      aud: 'appstoreconnect-v1',
    };
    const input = `${this.b64url(JSON.stringify(header))}.${this.b64url(JSON.stringify(payload))}`;
    // 🔴🔴 ASC는 JWS r‖s(64바이트) 서명을 요구 — Node 기본 DER이면 401. ieee-p1363 필수.
    const sig = crypto
      .createSign('SHA256')
      .update(input)
      .sign({ key: this.normalizeP8(p8), dsaEncoding: 'ieee-p1363' });
    return `${input}.${this.b64urlBytes(sig)}`;
  }

  // ── iOS 수집: GET /v1/apps/{id}/customerReviews (limit=200, links.next 커서) ──
  private async collectAppStore(
    p8: string,
    keyId: string,
    issuer: string,
    appId: string,
  ): Promise<ReviewRow[]> {
    const jwt = this.ascJwt(p8, keyId, issuer);
    const rows: ReviewRow[] = [];
    let url: string | null =
      `https://api.appstoreconnect.apple.com/v1/apps/${appId}/customerReviews` +
      `?limit=200&sort=-createdDate&include=response`;
    // 7일 창이라 페이지 수는 적지만, 커서를 안전 상한(10p)까지만 따라간다.
    for (let page = 0; page < 10 && url; page++) {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      if (!res.ok) throw new Error(`ASC ${res.status}`);
      const body: any = await res.json();
      // 답글(customerReviewResponses)은 included에 담긴다 — 리뷰 응답 id로 매핑.
      const replyById = new Map<string, { text: string; at: string | null }>();
      for (const inc of Array.isArray(body.included) ? body.included : []) {
        if (inc?.type === 'customerReviewResponses') {
          replyById.set(String(inc.id), {
            text: String(inc?.attributes?.responseBody ?? ''),
            at: inc?.attributes?.lastModifiedDate ?? null,
          });
        }
      }
      for (const r of Array.isArray(body.data) ? body.data : []) {
        const a = r?.attributes ?? {};
        const replyId = r?.relationships?.response?.data?.id;
        const reply = replyId ? replyById.get(String(replyId)) : undefined;
        rows.push({
          platform: 'appstore',
          storeReviewId: String(r?.id ?? ''),
          rating: Number(a.rating) || 1,
          title: a.title ?? null,
          body: String(a.body ?? ''),
          author: a.reviewerNickname ?? null,
          territory: a.territory ?? null,
          appVersion: null, // customerReviews는 앱 버전을 주지 않음
          reviewCreatedAt: new Date(a.createdDate ?? 0),
          reviewUpdatedAt: null,
          developerReply: reply?.text ?? null,
          replyUpdatedAt: reply?.at ? new Date(reply.at) : null,
          raw: r,
        });
      }
      url = body?.links?.next ?? null;
    }
    return rows;
  }

  /**
   * upsert — (platform, storeReviewId) 충돌 시 갱신.
   * 🔴 H-1: developerReply/replyUpdatedAt는 COALESCE로 보존 — 재수집 때 ASC가 답글을
   *   안 주거나 리뷰가 7일 창에서 떨어져도 기존 답글을 null로 덮지 않는다.
   */
  private async upsertRows(rows: ReviewRow[]): Promise<void> {
    if (rows.length === 0) return;
    for (const r of rows) {
      await this.repo.query(
        `INSERT INTO store_reviews
           (platform, "storeReviewId", rating, title, body, author, territory,
            "appVersion", "reviewCreatedAt", "reviewUpdatedAt", "developerReply",
            "replyUpdatedAt", raw, "fetchedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
         ON CONFLICT (platform, "storeReviewId") DO UPDATE SET
           rating = EXCLUDED.rating,
           title = EXCLUDED.title,
           body = EXCLUDED.body,
           author = EXCLUDED.author,
           territory = EXCLUDED.territory,
           "appVersion" = EXCLUDED."appVersion",
           "reviewCreatedAt" = EXCLUDED."reviewCreatedAt",
           "reviewUpdatedAt" = EXCLUDED."reviewUpdatedAt",
           "developerReply" = COALESCE(EXCLUDED."developerReply", store_reviews."developerReply"),
           "replyUpdatedAt" = COALESCE(EXCLUDED."replyUpdatedAt", store_reviews."replyUpdatedAt"),
           raw = EXCLUDED.raw,
           "fetchedAt" = now()`,
        [
          r.platform,
          r.storeReviewId,
          r.rating,
          r.title,
          r.body,
          r.author,
          r.territory,
          r.appVersion,
          r.reviewCreatedAt,
          r.reviewUpdatedAt,
          r.developerReply,
          r.replyUpdatedAt,
          r.raw == null ? null : JSON.stringify(r.raw),
        ],
      );
    }
  }

  // ── 조회: stats (관리 reviews_stats 동형) ──
  async stats(): Promise<Record<string, unknown>> {
    // KST 기준 오늘/이번주 (앱별 kst 헬퍼 부재 → 인라인 at time zone).
    const kstDay = `(date_trunc('day', (now() at time zone 'Asia/Seoul')) at time zone 'Asia/Seoul')`;
    const agg = await this.repo.query(`
      SELECT
        count(*)::int AS total_reviews,
        round(avg(rating)::numeric, 2) AS avg_rating,
        count(*) FILTER (WHERE rating = 1)::int AS r1,
        count(*) FILTER (WHERE rating = 2)::int AS r2,
        count(*) FILTER (WHERE rating = 3)::int AS r3,
        count(*) FILTER (WHERE rating = 4)::int AS r4,
        count(*) FILTER (WHERE rating = 5)::int AS r5,
        count(*) FILTER (WHERE "reviewCreatedAt" >= ${kstDay})::int AS new_today,
        count(*) FILTER (WHERE "reviewCreatedAt" >= ${kstDay} - interval '7 days')::int AS new_week,
        count(*) FILTER (WHERE platform = 'appstore')::int AS p_appstore,
        count(*) FILTER (WHERE platform = 'googleplay')::int AS p_googleplay
      FROM store_reviews
    `);
    const a = agg[0] ?? {};
    if (!a.total_reviews) {
      return {
        total_reviews: 0,
        avg_rating: null,
        rating_distribution: null,
        new_reviews_today: 0,
        new_reviews_week: 0,
        recent_reviews: [],
      };
    }
    const recent = await this.repo.query(`
      SELECT "storeReviewId" AS id, rating, title, body, author, platform,
             "reviewCreatedAt" AS created_at, "developerReply" AS developer_reply
      FROM store_reviews ORDER BY "reviewCreatedAt" DESC LIMIT 10
    `);
    return {
      total_reviews: a.total_reviews,
      avg_rating: a.avg_rating == null ? null : Number(a.avg_rating),
      rating_distribution: {
        '1': a.r1,
        '2': a.r2,
        '3': a.r3,
        '4': a.r4,
        '5': a.r5,
      },
      new_reviews_today: a.new_today,
      new_reviews_week: a.new_week,
      by_platform: { appstore: a.p_appstore, googleplay: a.p_googleplay },
      recent_reviews: recent,
    };
  }

  // ── 조회: list (관리 reviews_list 동형) ──
  async list(q: ListQuery): Promise<Record<string, unknown>> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.platform) {
      params.push(q.platform);
      where.push(`platform = $${params.length}`);
    }
    if (q.minRating != null) {
      params.push(q.minRating);
      where.push(`rating >= $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = await this.repo.query(
      `SELECT count(*)::int AS total FROM store_reviews ${whereSql}`,
      params,
    );
    const limit = Math.max(1, Math.min(100, q.limit));
    const offset = Math.max(0, q.offset);
    params.push(limit, offset);
    const reviews = await this.repo.query(
      `SELECT "storeReviewId" AS id, "storeReviewId" AS store_review_id, rating, title, body,
              author, platform, territory, "appVersion" AS app_version,
              "reviewCreatedAt" AS created_at, "reviewUpdatedAt" AS updated_at,
              "developerReply" AS developer_reply, "replyUpdatedAt" AS reply_updated_at
       FROM store_reviews ${whereSql}
       ORDER BY "reviewCreatedAt" DESC, "storeReviewId"
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { total: totalRow[0]?.total ?? 0, reviews };
  }

  // ── helpers ──
  private b64url(s: string): string {
    return Buffer.from(s).toString('base64url');
  }
  private b64urlBytes(b: Buffer): string {
    return b.toString('base64url');
  }
  /** env는 .p8 줄바꿈이 '\n' 리터럴로 들어올 수 있다 — 실제 개행으로 복원. */
  private normalizeP8(p8: string): string {
    return p8.includes('\\n') ? p8.replace(/\\n/g, '\n') : p8;
  }
}

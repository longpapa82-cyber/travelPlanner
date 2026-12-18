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
export interface ReviewRow {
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

/**
 * Google Play reviews.list의 한 리뷰(`comments[]` 구조)를 ReviewRow로 매핑한다.
 * 🔴 사용자 코멘트(userComment)가 없는 리뷰(별점만)는 null 반환 → 호출부에서 skip.
 *    각 리뷰의 comments[]는 userComment(사용자)와 developerComment(답글)를 담는다.
 * 순수 함수(fetch 무관) — 매핑/skip 규칙을 단위 테스트로 고정하기 위해 분리.
 */
export function mapGooglePlayReview(rv: any): ReviewRow | null {
  const comments = Array.isArray(rv?.comments) ? rv.comments : [];
  const userC = comments.find((c: any) => c?.userComment)?.userComment;
  const devC = comments.find((c: any) => c?.developerComment)?.developerComment;
  if (!userC) return null; // 사용자 코멘트 없는 건 skip (별점만 제외)
  const lastModSec = Number(userC.lastModified?.seconds ?? 0);
  const replySec = Number(devC?.lastModified?.seconds ?? 0);
  return {
    platform: 'googleplay',
    storeReviewId: String(rv.reviewId ?? ''),
    rating: Number(userC.starRating) || 1,
    title: null, // Play 리뷰엔 제목 없음
    body: String(userC.text ?? ''),
    author: rv.authorName ?? null,
    territory: userC.reviewerLanguage ?? null,
    appVersion: userC.appVersionName ?? null,
    reviewCreatedAt: new Date((lastModSec || 0) * 1000),
    reviewUpdatedAt: null,
    developerReply: devC?.text ?? null,
    replyUpdatedAt: replySec ? new Date(replySec * 1000) : null,
    raw: rv,
  };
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

  /**
   * 수집 실행(수동 트리거/cron 공용). iOS·Android를 각각 독립 try-catch로 모아
   * upsert 한다 — 한쪽 스토어 설정이 없거나 실패해도 다른 쪽 수집을 막지 않는다.
   * 둘 다 미설정이면 skip.
   */
  async collectStoreReviews(): Promise<{ ios: number; android: number; upserted: number }> {
    const p8 = this.config.get<string>('ASC_P8');
    const keyId = this.config.get<string>('ASC_KEY_ID');
    const issuer = this.config.get<string>('ASC_ISSUER_ID');
    const appId = this.config.get<string>('ASC_APP_ID');
    const gplaySa = this.config.get<string>('GPLAY_SA_JSON');
    const gplayPkg = this.config.get<string>('GPLAY_PACKAGE_NAME');
    const iosConfigured = !!(p8 && keyId && issuer && appId);
    const androidConfigured = !!(gplaySa && gplayPkg);
    if (!iosConfigured && !androidConfigured) {
      this.logger.warn('store-reviews: neither ASC nor GPLAY env configured — skip');
      return { ios: 0, android: 0, upserted: 0 };
    }

    let ios = 0;
    if (iosConfigured) {
      try {
        const rows = await this.collectAppStore(p8!, keyId!, issuer!, appId!);
        await this.upsertRows(rows);
        ios = rows.length;
      } catch (e) {
        this.logger.error(`store-reviews appstore collect failed: ${(e as Error).message}`);
      }
    }

    let android = 0;
    if (androidConfigured) {
      try {
        const rows = await this.collectGooglePlay(gplaySa!, gplayPkg!);
        await this.upsertRows(rows);
        android = rows.length;
      } catch (e) {
        this.logger.error(`store-reviews googleplay collect failed: ${(e as Error).message}`);
      }
    }

    return { ios, android, upserted: ios + android };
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

  // ── RS256 JWT → OAuth2 access_token (Google 서비스계정) ──
  // 🔴 iOS(ES256·ieee-p1363)와 다른 알고리즘: 서비스계정 private_key(PKCS#8 RSA)로
  //    RSA-SHA256 서명(기본 PKCS#1). dsaEncoding을 쓰지 않는다.
  private async gplayToken(saJson: string): Promise<string> {
    const sa = JSON.parse(saJson) as { client_email: string; private_key: string };
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claim = {
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    };
    const input = `${this.b64url(JSON.stringify(header))}.${this.b64url(JSON.stringify(claim))}`;
    const sig = crypto
      .createSign('RSA-SHA256')
      .update(input)
      .sign(this.normalizeP8(sa.private_key));
    const assertion = `${input}.${this.b64urlBytes(sig)}`;
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    });
    if (!res.ok) throw new Error(`GPlay token ${res.status}`);
    const tok: any = await res.json();
    return String(tok.access_token);
  }

  // ── Android 수집: GET androidpublisher/v3/applications/{pkg}/reviews ──
  // 🔴 Google Play는 댓글(userComment) 있는 최근 ~7일 리뷰만 반환 → 0건도 정상.
  //    각 리뷰는 comments[] = userComment(사용자) + developerComment(답글).
  private async collectGooglePlay(saJson: string, packageName: string): Promise<ReviewRow[]> {
    const token = await this.gplayToken(saJson);
    const rows: ReviewRow[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < 10; page++) {
      const u = new URL(
        `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/reviews`,
      );
      u.searchParams.set('maxResults', '100');
      if (pageToken) u.searchParams.set('token', pageToken);
      const res = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error(`GPlay reviews ${res.status}`);
      const body: any = await res.json();
      for (const rv of Array.isArray(body.reviews) ? body.reviews : []) {
        const row = mapGooglePlayReview(rv);
        if (row) rows.push(row);
      }
      pageToken = body?.tokenPagination?.nextPageToken ?? null;
      if (!pageToken) break;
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

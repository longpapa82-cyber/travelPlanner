import { mapGooglePlayReview } from './store-reviews.service';

/**
 * Google Play 리뷰 매핑(mapGooglePlayReview) 단위 테스트.
 * 수집기 fetch와 무관한 순수 매핑/skip 규칙만 고정한다. 라이브 reviews.list
 * 호출은 별도 실측으로 검증됨(0건=정상). 가장 실수하기 쉬운 지점:
 *  - comments[]에서 userComment/developerComment 분리 추출
 *  - userComment 없는 리뷰(별점만) skip
 *  - lastModified.seconds(Unix) → Date 변환
 */
describe('mapGooglePlayReview', () => {
  const baseUserComment = {
    text: '산책 기록 편해요',
    starRating: 5,
    reviewerLanguage: 'ko',
    appVersionName: '1.7.6',
    lastModified: { seconds: 1734500000, nanos: 0 },
  };

  it('maps a user comment into a googleplay ReviewRow', () => {
    const row = mapGooglePlayReview({
      reviewId: 'gp-1',
      authorName: '홍길동',
      comments: [{ userComment: baseUserComment }],
    });
    expect(row).not.toBeNull();
    expect(row!.platform).toBe('googleplay');
    expect(row!.storeReviewId).toBe('gp-1');
    expect(row!.rating).toBe(5);
    expect(row!.title).toBeNull(); // Play 리뷰엔 제목 없음
    expect(row!.body).toBe('산책 기록 편해요');
    expect(row!.author).toBe('홍길동');
    expect(row!.territory).toBe('ko');
    expect(row!.appVersion).toBe('1.7.6');
    expect(row!.reviewCreatedAt).toEqual(new Date(1734500000 * 1000));
    expect(row!.developerReply).toBeNull();
  });

  it('skips a review with no userComment (rating-only) by returning null', () => {
    const row = mapGooglePlayReview({
      reviewId: 'gp-2',
      comments: [{ developerComment: { text: '답글만 있음' } }],
    });
    expect(row).toBeNull();
  });

  it('skips a review with empty comments', () => {
    expect(mapGooglePlayReview({ reviewId: 'gp-3', comments: [] })).toBeNull();
    expect(mapGooglePlayReview({ reviewId: 'gp-4' })).toBeNull();
  });

  it('surfaces a developer reply and its timestamp', () => {
    const row = mapGooglePlayReview({
      reviewId: 'gp-5',
      authorName: '김철수',
      comments: [
        { userComment: baseUserComment },
        {
          developerComment: {
            text: '감사합니다!',
            lastModified: { seconds: 1734600000 },
          },
        },
      ],
    });
    expect(row!.developerReply).toBe('감사합니다!');
    expect(row!.replyUpdatedAt).toEqual(new Date(1734600000 * 1000));
  });

  it('clamps a missing/invalid starRating up to 1 instead of 0/NaN', () => {
    const row = mapGooglePlayReview({
      reviewId: 'gp-6',
      comments: [
        { userComment: { ...baseUserComment, starRating: undefined } },
      ],
    });
    expect(row!.rating).toBe(1);
  });
});

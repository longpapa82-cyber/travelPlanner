/**
 * E13 회귀 테스트 — error_logs free-text의 PII 마스킹.
 * 명확한 개인식별/자격증명만 가리고, 진단에 필요한 식별자(UUID·파일경로·숫자)는
 * 보존하는 균형을 고정한다.
 */
import { maskPii, maskBounded } from './sanitize';

describe('maskPii — E13 민감정보 선별 마스킹', () => {
  it('이메일을 마스킹하되 첫 글자 힌트는 남긴다', () => {
    expect(maskPii('login failed for alice@example.com')).toBe(
      'login failed for a***@***',
    );
  });

  it('JWT(ey...) 토큰을 마스킹한다', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abc_DEF-123';
    expect(maskPii(`Authorization header ${jwt} rejected`)).toContain('[jwt]');
    expect(maskPii(`x ${jwt}`)).not.toContain('eyJhbGci');
  });

  it('key=value 형태의 자격증명을 redact한다', () => {
    expect(maskPii('url?token=abc123secret&x=1')).toContain('token=[redacted]');
    expect(maskPii('password=hunter2')).toBe('password=[redacted]');
    expect(maskPii('refresh_token: zzz999')).toContain(
      'refresh_token=[redacted]',
    );
  });

  it('진단 식별자는 보존한다 (과도 마스킹 방지)', () => {
    // UUID·파일경로·일반 숫자열·상태코드는 그대로.
    const s =
      'TripNotFound id=550e8400-e29b-41d4-a716-446655440000 at trips.service.ts:642 status=404';
    expect(maskPii(s)).toBe(s);
  });

  it('비문자열/빈값은 그대로 통과', () => {
    expect(maskPii(undefined)).toBeUndefined();
    expect(maskPii('')).toBe('');
    expect(maskPii('no secrets here, just an error')).toBe(
      'no secrets here, just an error',
    );
  });

  it('여러 PII가 섞여도 각각 마스킹한다', () => {
    const r = maskPii('user bob@test.io token=xyz failed');
    expect(r).toContain('b***@***');
    expect(r).toContain('token=[redacted]');
    expect(r).not.toContain('bob@test.io');
    expect(r).not.toContain('xyz');
  });
});

describe('maskBounded — redact-before-truncate + ReDoS cap', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abc_DEF-123';

  it('저장 길이 경계에 걸친 JWT도 마스킹된다 (truncate 먼저였으면 통과됐을 케이스)', () => {
    // Pad so the JWT straddles the storeLen boundary. maskPii(x.slice(0,N))
    // would sever the JWT and store the partial token verbatim; maskBounded
    // masks first, so the whole token is replaced before the cut.
    const padded = 'x'.repeat(480) + ' ' + jwt + ' tail';
    const out = maskBounded(padded, 500)!;
    expect(out).toContain('[jwt]');
    expect(out).not.toContain('eyJhbGci');
  });

  it('저장 길이로 최종 절단한다', () => {
    const out = maskBounded('a'.repeat(1000), 500)!;
    expect(out.length).toBeLessThanOrEqual(500);
  });

  it('적대적 대용량 입력을 상한으로 bound 해 ReDoS를 막는다 (<50ms)', () => {
    const t0 = Date.now();
    maskBounded('a'.repeat(200_000), 500);
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it('비문자열은 그대로 통과시킨다', () => {
    expect(maskBounded(undefined, 500)).toBeUndefined();
  });
});

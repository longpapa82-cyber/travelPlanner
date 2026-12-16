import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsInt,
  IsUrl,
  IsUUID,
  IsDateString,
  Min,
  Max,
  MaxLength,
  IsObject,
} from 'class-validator';

// DTO bounds mirror the affiliate_clicks column limits so an oversized value is
// a clear 400 at the boundary instead of a DB truncation / swallowed 500.
export class TrackAffiliateClickDto {
  /**
   * 제휴 파트너
   * @example 'booking'
   */
  @IsString()
  @IsNotEmpty()
  @MaxLength(50) // column varchar(50)
  provider: string;

  /**
   * 여행 목적지
   * @example '도쿄'
   */
  @IsOptional()
  @IsString()
  @MaxLength(255) // column varchar(255)
  destination?: string;

  /**
   * 체크인 날짜 (ISO format)
   * @example '2026-03-01'
   */
  @IsOptional()
  @IsDateString()
  checkIn?: string;

  /**
   * 체크아웃 날짜 (ISO format)
   * @example '2026-03-05'
   */
  @IsOptional()
  @IsDateString()
  checkOut?: string;

  /**
   * 여행 인원
   * @example 2
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100) // realistic cap; column is int
  travelers?: number;

  /**
   * 추적 ID
   * @example 'trip_123'
   */
  @IsOptional()
  @IsString()
  @MaxLength(100) // column varchar(100)
  trackingId?: string;

  /**
   * 생성된 제휴 URL
   */
  @IsOptional()
  @IsUrl()
  affiliateUrl?: string;

  /**
   * Referrer URL
   */
  @IsOptional()
  @IsString()
  @MaxLength(2048) // column is text; bound to a sane URL length
  referrer?: string;

  /**
   * 연관된 여행 ID
   */
  @IsOptional()
  @IsUUID() // column uuid FK — reject non-UUID before the DB rejects it
  tripId?: string;

  /**
   * 추가 메타데이터
   */
  @IsOptional()
  @IsObject()
  metadata?: Record<string, any>;
}

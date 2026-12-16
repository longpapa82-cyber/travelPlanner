import {
  IsArray,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
  ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';

// analytics_events columns: name varchar(100), clientTimestamp bigint.
// Bound the DTO to those so an oversized/garbage value is a 400, not a DB
// error (which the controller currently swallows).
class EventPayloadDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100) // column varchar(100)
  name: string;

  @IsOptional()
  @IsObject()
  properties?: Record<string, any>;

  // Epoch ms as a safe integer; reject fractional / absurd magnitudes.
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  timestamp: number;
}

export class TrackEventsDto {
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => EventPayloadDto)
  events: EventPayloadDto[];
}

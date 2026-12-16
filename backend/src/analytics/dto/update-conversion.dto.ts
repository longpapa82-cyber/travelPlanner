import { IsOptional, IsNumber, Min, Max } from 'class-validator';

// Money columns are decimal(10,2): max 99999999.99, exactly 2 decimals.
// maxDecimalPlaces rejects excess precision (e.g. 0.001) at the boundary
// instead of letting the DB silently round financial figures.
const MONEY_MAX = 99999999.99;

export class UpdateConversionDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  conversionValue?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MONEY_MAX)
  commission?: number;
}

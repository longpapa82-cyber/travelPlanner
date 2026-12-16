/**
 * DTO bound regression — affiliate-click / conversion / events validation must
 * mirror the DB column limits so oversized/garbage input is a clean 400 at the
 * boundary rather than a DB truncation or a swallowed 500 (code-review batch 6).
 */
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { TrackAffiliateClickDto } from './track-affiliate-click.dto';
import { UpdateConversionDto } from './update-conversion.dto';
import { TrackEventsDto } from './track-events.dto';

async function errorsFor(cls: any, input: Record<string, unknown>) {
  return validate(plainToInstance(cls, input));
}

describe('TrackAffiliateClickDto bounds', () => {
  it('accepts a valid payload', async () => {
    const errors = await errorsFor(TrackAffiliateClickDto, {
      provider: 'booking',
      destination: 'Tokyo',
      travelers: 2,
    });
    expect(errors).toHaveLength(0);
  });

  it('rejects provider over 50 chars and empty provider', async () => {
    expect(
      await errorsFor(TrackAffiliateClickDto, { provider: 'a'.repeat(51) }),
    ).not.toHaveLength(0);
    expect(
      await errorsFor(TrackAffiliateClickDto, { provider: '' }),
    ).not.toHaveLength(0);
  });

  it('rejects destination over 255 and travelers over 100', async () => {
    expect(
      await errorsFor(TrackAffiliateClickDto, {
        provider: 'x',
        destination: 'd'.repeat(256),
      }),
    ).not.toHaveLength(0);
    expect(
      await errorsFor(TrackAffiliateClickDto, { provider: 'x', travelers: 101 }),
    ).not.toHaveLength(0);
  });

  it('rejects non-UUID tripId', async () => {
    expect(
      await errorsFor(TrackAffiliateClickDto, {
        provider: 'x',
        tripId: 'not-a-uuid',
      }),
    ).not.toHaveLength(0);
    expect(
      await errorsFor(TrackAffiliateClickDto, {
        provider: 'x',
        tripId: '123e4567-e89b-12d3-a456-426614174000',
      }),
    ).toHaveLength(0);
  });
});

describe('UpdateConversionDto money bounds', () => {
  it('rejects >2 decimal places and over-cap values', async () => {
    expect(
      await errorsFor(UpdateConversionDto, { commission: 0.001 }),
    ).not.toHaveLength(0);
    expect(
      await errorsFor(UpdateConversionDto, { conversionValue: 1e100 }),
    ).not.toHaveLength(0);
    expect(
      await errorsFor(UpdateConversionDto, {
        conversionValue: 1234.56,
        commission: 12.34,
      }),
    ).toHaveLength(0);
  });
});

describe('TrackEventsDto bounds', () => {
  it('rejects empty/over-long name and fractional timestamp', async () => {
    expect(
      await errorsFor(TrackEventsDto, {
        events: [{ name: '', timestamp: 1 }],
      }),
    ).not.toHaveLength(0);
    expect(
      await errorsFor(TrackEventsDto, {
        events: [{ name: 'n'.repeat(101), timestamp: 1 }],
      }),
    ).not.toHaveLength(0);
    expect(
      await errorsFor(TrackEventsDto, {
        events: [{ name: 'app_open', timestamp: 1.5 }],
      }),
    ).not.toHaveLength(0);
  });

  it('accepts a valid event', async () => {
    expect(
      await errorsFor(TrackEventsDto, {
        events: [{ name: 'app_open', timestamp: 1734300000000 }],
      }),
    ).toHaveLength(0);
  });
});

import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  Req,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AnalyticsEvent } from './entities/analytics-event.entity';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { TrackEventsDto } from './dto/track-events.dto';
import { Request } from 'express';

@Controller('analytics')
export class EventsController {
  private readonly logger = new Logger(EventsController.name);

  constructor(
    @InjectRepository(AnalyticsEvent)
    private readonly eventRepo: Repository<AnalyticsEvent>,
  ) {}

  @Post('events')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(OptionalJwtAuthGuard)
  async trackEvents(
    @Body() dto: TrackEventsDto,
    @Req() req: Request & { user?: { userId: string } },
  ) {
    const userId = req.user?.userId;
    const events = dto.events.slice(0, 100);

    if (events.length === 0) return;

    const entities = events.map((e) =>
      this.eventRepo.create({
        name: e.name,
        platform: e.properties?.platform as string,
        properties: e.properties,
        userId,
        clientTimestamp: e.timestamp,
      }),
    );

    // Best-effort — telemetry must not 500 the beacon — but surface the failure
    // instead of swallowing it silently (dropped events were previously
    // indistinguishable from a successful insert).
    await this.eventRepo.save(entities).catch((err: unknown) => {
      this.logger.warn(
        `Dropped ${entities.length} analytics events (save failed): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }
}

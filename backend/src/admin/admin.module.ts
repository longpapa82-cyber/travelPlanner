import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entity';
import { Trip } from '../trips/entities/trip.entity';
import { ErrorLog } from './entities/error-log.entity';
import { AuditLog } from './entities/audit-log.entity';
import { Announcement } from './entities/announcement.entity';
import { AnnouncementRead } from './entities/announcement-read.entity';
import { StoreReview } from './entities/store-review.entity';
import { AdminService } from './admin.service';
import { AuditService } from './audit.service';
import { AnnouncementService } from './announcement.service';
import { StoreReviewsService } from './store-reviews.service';
import { ApiUsageModule } from './api-usage.module';
import {
  AdminController,
  AnnouncementsPublicController,
  ErrorLogController,
} from './admin.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      Trip,
      ErrorLog,
      AuditLog,
      Announcement,
      AnnouncementRead,
      StoreReview,
    ]),
    ApiUsageModule,
  ],
  controllers: [
    AdminController,
    AnnouncementsPublicController,
    ErrorLogController,
  ],
  providers: [
    AdminService,
    AuditService,
    AnnouncementService,
    StoreReviewsService,
  ],
  exports: [AdminService, AuditService, AnnouncementService],
})
export class AdminModule {}

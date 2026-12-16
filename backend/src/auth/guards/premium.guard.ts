import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { CACHE_MANAGER, Cache } from '@nestjs/cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User, SubscriptionTier } from '../../users/entities/user.entity';

const PREMIUM_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

@Injectable()
export class PremiumGuard implements CanActivate {
  constructor(
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    @InjectRepository(User) private readonly userRepository: Repository<User>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const userId = request.user?.userId;

    if (!userId) {
      throw new ForbiddenException('Authentication required');
    }

    // Check Redis cache
    const cached = await this.cacheManager.get<string>(`premium:${userId}`);
    if (cached === 'true') return true;
    if (cached === 'false') {
      throw new ForbiddenException('Premium subscription required');
    }

    // Cache miss — check DB
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: ['id', 'subscriptionTier', 'subscriptionExpiresAt'],
    });

    const isPremium =
      user?.subscriptionTier === SubscriptionTier.PREMIUM &&
      (!user.subscriptionExpiresAt ||
        new Date(user.subscriptionExpiresAt) > new Date());

    // Cache result. For a time-bounded subscription, cap a positive entry's TTL
    // at the remaining entitlement so premium access cannot survive the actual
    // expiry by up to PREMIUM_CACHE_TTL. A null expiry means lifetime premium —
    // the full TTL is correct there.
    let ttl = PREMIUM_CACHE_TTL;
    if (isPremium && user?.subscriptionExpiresAt) {
      const remainingMs =
        new Date(user.subscriptionExpiresAt).getTime() - Date.now();
      ttl = Math.max(1000, Math.min(PREMIUM_CACHE_TTL, remainingMs));
    }
    await this.cacheManager.set(
      `premium:${userId}`,
      isPremium ? 'true' : 'false',
      ttl,
    );

    if (!isPremium) {
      throw new ForbiddenException('Premium subscription required');
    }

    return true;
  }
}

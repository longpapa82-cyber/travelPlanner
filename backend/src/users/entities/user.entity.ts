import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

export enum AuthProvider {
  EMAIL = 'email',
  GOOGLE = 'google',
  APPLE = 'apple',
  KAKAO = 'kakao',
}

export enum UserRole {
  USER = 'user',
  ADMIN = 'admin',
}

export enum SubscriptionTier {
  FREE = 'free',
  PREMIUM = 'premium',
}

export enum SubscriptionPlatform {
  IOS = 'ios',
  ANDROID = 'android',
  WEB = 'web',
}

@Entity('users')
@Index(['provider', 'providerId'])
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', unique: true, nullable: true })
  email?: string;

  @Column({ type: 'varchar', nullable: true, select: false })
  passwordHash?: string;

  @Column({
    type: 'enum',
    enum: AuthProvider,
    default: AuthProvider.EMAIL,
  })
  provider: AuthProvider;

  @Column({ type: 'varchar', nullable: true, select: false })
  providerId?: string;

  @Column({ type: 'varchar', length: 100 })
  name: string;

  @Column({ type: 'varchar', nullable: true })
  profileImage?: string;

  @Column({
    type: 'enum',
    enum: UserRole,
    default: UserRole.USER,
  })
  role: UserRole;

  @Column({ default: false })
  isEmailVerified: boolean;

  // `| null` so these credential columns can be explicitly CLEARED (set to
  // NULL) on consumption. TypeORM omits `undefined` from UPDATE SET, which
  // would leave a used reset/verification token or disabled-2FA secret in the
  // row — set null, not undefined, to actually clear them.
  @Column({ type: 'varchar', nullable: true, select: false })
  emailVerificationToken?: string | null;

  @Column({ type: 'timestamp', nullable: true })
  emailVerificationExpiry?: Date | null;

  @Column({ type: 'int', default: 0 })
  emailVerificationAttempts: number;

  @Column({ type: 'timestamp', nullable: true })
  lastVerificationSentAt?: Date | null;

  @Column({ type: 'varchar', nullable: true, select: false })
  passwordResetToken?: string | null;

  @Column({ type: 'timestamp', nullable: true })
  passwordResetExpiry?: Date | null;

  @Column({ type: 'int', default: 0 })
  passwordResetAttempts: number;

  @Column({ default: false })
  isTwoFactorEnabled: boolean;

  @Column({ type: 'varchar', nullable: true, select: false })
  twoFactorSecret?: string | null;

  @Column({ type: 'simple-array', nullable: true, select: false })
  twoFactorBackupCodes?: string[] | null;

  @Column({ type: 'varchar', nullable: true, select: false })
  pushToken?: string | null;

  @Column({ type: 'jsonb', nullable: true })
  travelPreferences?: {
    budget?: string;
    travelStyle?: string;
    interests?: string[];
  };

  @Column({ type: 'timestamp', nullable: true })
  lastLoginAt?: Date;

  // Last time the user was seen active (updated on full login AND on token
  // refresh). lastLoginAt only tracks full re-authentication, so long-lived
  // sessions that silently refresh look stale in the admin list; lastActiveAt
  // reflects actual recent access. Refresh throttles writes to token lifetime.
  @Column({ type: 'timestamp', nullable: true })
  lastActiveAt?: Date;

  @Column({ type: 'varchar', length: 10, nullable: true })
  lastPlatform?: 'web' | 'ios' | 'android';

  @Column({ type: 'text', nullable: true, select: false })
  lastUserAgent?: string;

  @Column({ type: 'int', default: 0 })
  followersCount: number;

  @Column({ type: 'int', default: 0 })
  followingCount: number;

  @Column({
    type: 'enum',
    enum: SubscriptionTier,
    default: SubscriptionTier.FREE,
  })
  subscriptionTier: SubscriptionTier;

  @Column({
    type: 'enum',
    enum: SubscriptionPlatform,
    nullable: true,
  })
  subscriptionPlatform?: SubscriptionPlatform;

  @Column({ type: 'timestamp', nullable: true })
  subscriptionExpiresAt?: Date;

  @Column({ type: 'timestamp', nullable: true })
  subscriptionStartedAt?: Date;

  @Column({ type: 'varchar', length: 16, nullable: true })
  subscriptionPlanType?: 'monthly' | 'yearly';

  @Column({ type: 'boolean', nullable: true, default: null })
  subscriptionIsSandbox?: boolean | null;

  @Column({ type: 'varchar', nullable: true, select: false })
  revenuecatAppUserId?: string;

  @Column({ type: 'varchar', nullable: true, select: false })
  paddleCustomerId?: string;

  @Column({ type: 'text', nullable: true, select: false })
  appleRefreshToken?: string;

  // Note: stripeCustomerId was migrated to paddleCustomerId in migration 1740400000000
  // stripeSubscriptionId was also removed from the database

  @Column({ type: 'int', default: 0 })
  aiTripsUsedThisMonth: number;

  @Column({ default: true })
  isActive: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  // Relations will be added later
  // @OneToMany(() => Trip, (trip) => trip.user)
  // trips: Trip[];
}

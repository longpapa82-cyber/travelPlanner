import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { UnauthorizedException, BadRequestException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { EmailService } from '../email/email.service';
import { AuditService } from '../admin/audit.service';
import { AuthProvider } from '../users/entities/user.entity';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { AuthResponse } from './interfaces/auth-response.interface';
import { isEmailDomainDeliverable } from '../common/email-domain';
import { verifySync } from 'otplib';

jest.mock('../common/email-domain');
const mockIsEmailDomainDeliverable =
  isEmailDomainDeliverable as jest.MockedFunction<
    typeof isEmailDomainDeliverable
  >;

// Mock otplib so TOTP re-auth tests can force valid/invalid without a real secret.
jest.mock('otplib', () => ({
  ...jest.requireActual('otplib'),
  verifySync: jest.fn(),
}));
const mockVerifySync = verifySync as jest.MockedFunction<typeof verifySync>;

describe('AuthService', () => {
  let service: AuthService;
  let usersService: jest.Mocked<UsersService>;
  let jwtService: jest.Mocked<JwtService>;
  let configService: jest.Mocked<ConfigService>;
  let cacheManager: { get: jest.Mock; set: jest.Mock; del: jest.Mock };

  const mockUser = {
    id: 'test-user-id',
    email: 'test@example.com',
    name: 'Test User',
    provider: AuthProvider.EMAIL,
    profileImage: null,
    isEmailVerified: false,
    isTwoFactorEnabled: false,
    // V174 (P0-3): subscription/quota fields consumed by getProfile().
    subscriptionTier: 'free' as const,
    subscriptionPlatform: undefined,
    subscriptionExpiresAt: undefined,
    subscriptionStartedAt: undefined,
    subscriptionPlanType: undefined,
    aiTripsUsedThisMonth: 0,
    role: 'user',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockTokens = {
    accessToken: 'mock-access-token',
    refreshToken: 'mock-refresh-token',
  };

  beforeEach(async () => {
    // Default: domain is deliverable so existing register tests are unaffected.
    mockIsEmailDomainDeliverable.mockResolvedValue({
      deliverable: true,
      reason: 'has_mx',
    });

    const mockUsersService = {
      findByEmail: jest.fn(),
      create: jest.fn(),
      // 레이스 안전 OAuth 가입 메서드(23505 충돌 시 기존 row 재조회)
      createOrFindOAuthUser: jest.fn(),
      validatePassword: jest.fn(),
      findById: jest.fn(),
      findByProviderAndId: jest.fn(),
      update: jest.fn().mockResolvedValue(undefined),
      generateEmailVerificationToken: jest
        .fn()
        .mockResolvedValue('mock-verification-token'),
      refreshUnverifiedRegistration: jest.fn(),
      hardDeleteUnverifiedUser: jest.fn().mockResolvedValue(undefined),
      findByIdWithTwoFactor: jest.fn(),
      updateBackupCodes: jest.fn().mockResolvedValue(undefined),
    };

    const mockJwtService = {
      signAsync: jest.fn(),
      verifyAsync: jest.fn(),
    };

    const mockConfigService = {
      get: jest.fn(),
    };

    const mockCacheManager = {
      get: jest.fn(),
      set: jest.fn(),
      del: jest.fn(),
    };

    const mockEmailService = {
      sendVerificationEmail: jest.fn(),
      sendPasswordResetEmail: jest.fn(),
    };

    const mockAuditService = {
      log: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: mockUsersService },
        { provide: JwtService, useValue: mockJwtService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: EmailService, useValue: mockEmailService },
        { provide: AuditService, useValue: mockAuditService },
        { provide: CACHE_MANAGER, useValue: mockCacheManager },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    usersService = module.get(UsersService);
    jwtService = module.get(JwtService);
    configService = module.get(ConfigService);
    cacheManager = module.get(CACHE_MANAGER);

    // Default config mock responses
    configService.get.mockImplementation((key: string) => {
      const config = {
        'jwt.secret': 'test-secret',
        'jwt.expiresIn': '15m',
        'jwt.refreshSecret': 'test-refresh-secret',
        'jwt.refreshExpiresIn': '7d',
      };
      return config[key];
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('register', () => {
    const registerDto: RegisterDto = {
      email: 'newuser@example.com',
      password: 'StrongPassword123!',
      name: 'New User',
    };

    it('rejects when the email domain is conclusively undeliverable', async () => {
      mockIsEmailDomainDeliverable.mockResolvedValue({
        deliverable: false,
        reason: 'no_records',
      });

      await expect(service.register(registerDto)).rejects.toThrow(
        BadRequestException,
      );
      // Must short-circuit before any DB write or lookup.
      expect(usersService.findByEmail).not.toHaveBeenCalled();
      expect(usersService.create).not.toHaveBeenCalled();
    });

    it('proceeds normally when the domain check fails open (inconclusive DNS)', async () => {
      mockIsEmailDomainDeliverable.mockResolvedValue({
        deliverable: true,
        reason: 'check_skipped',
      });
      usersService.findByEmail.mockResolvedValue(null);
      usersService.create.mockResolvedValue(mockUser as any);
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      const result = await service.register(registerDto);

      expect(result.action).toBe('created');
      expect(usersService.create).toHaveBeenCalled();
    });

    it('creates a new user and returns a resume token (not full auth)', async () => {
      usersService.findByEmail.mockResolvedValue(null);
      usersService.create.mockResolvedValue(mockUser as any);
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      const result = await service.register(registerDto);

      expect(usersService.findByEmail).toHaveBeenCalledWith(registerDto.email);
      expect(usersService.create).toHaveBeenCalledWith({
        email: registerDto.email,
        password: registerDto.password,
        name: registerDto.name,
        provider: AuthProvider.EMAIL,
      });
      expect(result).toEqual({
        action: 'created',
        user: {
          id: mockUser.id,
          email: mockUser.email,
          name: mockUser.name,
          provider: mockUser.provider,
          profileImage: null,
          isEmailVerified: false,
        },
        resumeToken: 'mock-resume-token',
        requiresEmailVerification: true,
      });
      // Must not leak access/refresh tokens
      expect(result).not.toHaveProperty('accessToken');
      expect(result).not.toHaveProperty('refreshToken');
    });

    it('signs the resume token with scope=pending_verification and 15m expiry', async () => {
      usersService.findByEmail.mockResolvedValue(null);
      usersService.create.mockResolvedValue(mockUser as any);
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      await service.register(registerDto);

      expect(jwtService.signAsync).toHaveBeenCalledTimes(1);
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          sub: mockUser.id,
          email: mockUser.email,
          scope: 'pending_verification',
          purpose: 'pending_verification',
        }),
        { secret: 'test-secret', expiresIn: '15m' },
      );
    });

    it('throws EMAIL_EXISTS when a verified account already exists', async () => {
      const verifiedUser = { ...mockUser, isEmailVerified: true };
      usersService.findByEmail.mockResolvedValue(verifiedUser as any);

      await expect(service.register(registerDto, 'en')).rejects.toThrow(
        BadRequestException,
      );
      expect(usersService.create).not.toHaveBeenCalled();
      expect(usersService.refreshUnverifiedRegistration).not.toHaveBeenCalled();
    });

    it('throws EMAIL_EXISTS when a non-EMAIL provider owns the address', async () => {
      const googleUser = {
        ...mockUser,
        provider: AuthProvider.GOOGLE,
        isEmailVerified: true,
      };
      usersService.findByEmail.mockResolvedValue(googleUser as any);

      await expect(service.register(registerDto, 'en')).rejects.toThrow(
        BadRequestException,
      );
      expect(usersService.refreshUnverifiedRegistration).not.toHaveBeenCalled();
    });

    it('refreshes an abandoned unverified EMAIL row instead of rejecting', async () => {
      const abandonedUser = {
        ...mockUser,
        provider: AuthProvider.EMAIL,
        isEmailVerified: false,
      };
      usersService.findByEmail.mockResolvedValue(abandonedUser as any);
      usersService.refreshUnverifiedRegistration.mockResolvedValue(
        abandonedUser as any,
      );
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      const result = await service.register(registerDto);

      expect(usersService.refreshUnverifiedRegistration).toHaveBeenCalledWith(
        abandonedUser,
        { password: registerDto.password, name: registerDto.name },
      );
      expect(usersService.create).not.toHaveBeenCalled();
      expect(result.resumeToken).toBe('mock-resume-token');
      expect(result.requiresEmailVerification).toBe(true);
    });

    // V115 (V114-8): register response carries a discriminator so the
    // frontend can distinguish first-time signups from in-place refreshes
    // of abandoned ones — the linchpin of the "continue vs start over"
    // 2-way dialog.
    it("returns action='created' for brand-new signups", async () => {
      usersService.findByEmail.mockResolvedValue(null);
      usersService.create.mockResolvedValue(mockUser as any);
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      const result = await service.register(registerDto);
      expect(result.action).toBe('created');
    });

    it("returns action='refreshed' when re-entering an abandoned signup", async () => {
      const abandoned = { ...mockUser, isEmailVerified: false };
      usersService.findByEmail.mockResolvedValue(abandoned as any);
      usersService.refreshUnverifiedRegistration.mockResolvedValue(
        abandoned as any,
      );
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      const result = await service.register(registerDto);
      expect(result.action).toBe('refreshed');
    });
  });

  describe('registerForce', () => {
    const registerDto: RegisterDto = {
      email: 'test@example.com',
      password: 'Test1234!',
      name: 'Test User',
    };

    // V115 (V114-8): the hard-reset path must refuse to delete verified
    // accounts under any circumstance — this is the primary safety rail
    // against using register-force as an account-takeover primitive.
    it('rejects with EMAIL_EXISTS when the existing user is verified', async () => {
      const verified = { ...mockUser, isEmailVerified: true };
      usersService.findByEmail.mockResolvedValue(verified as any);

      await expect(service.registerForce(registerDto)).rejects.toThrow(
        BadRequestException,
      );
      expect(usersService.hardDeleteUnverifiedUser).not.toHaveBeenCalled();
      expect(usersService.create).not.toHaveBeenCalled();
    });

    it('rejects with EMAIL_EXISTS when the existing user is a social provider', async () => {
      const social = {
        ...mockUser,
        provider: AuthProvider.GOOGLE,
        isEmailVerified: true,
      };
      usersService.findByEmail.mockResolvedValue(social as any);

      await expect(service.registerForce(registerDto)).rejects.toThrow(
        BadRequestException,
      );
      expect(usersService.hardDeleteUnverifiedUser).not.toHaveBeenCalled();
    });

    it('hard-deletes the abandoned row and creates a fresh one', async () => {
      const abandoned = { ...mockUser, id: 'old-id', isEmailVerified: false };
      usersService.findByEmail
        .mockResolvedValueOnce(abandoned as any) // first call in registerForce
        .mockResolvedValueOnce(null); // second call inside register() after delete
      usersService.create.mockResolvedValue({
        ...mockUser,
        id: 'new-id',
      } as any);
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      const result = await service.registerForce(registerDto);

      expect(usersService.hardDeleteUnverifiedUser).toHaveBeenCalledWith(
        'old-id',
      );
      expect(usersService.create).toHaveBeenCalled();
      expect(result.action).toBe('created');
    });

    it('proceeds to create when no user exists (defensive path)', async () => {
      usersService.findByEmail.mockResolvedValue(null);
      usersService.create.mockResolvedValue(mockUser as any);
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      const result = await service.registerForce(registerDto);
      expect(usersService.hardDeleteUnverifiedUser).not.toHaveBeenCalled();
      expect(result.action).toBe('created');
    });
  });

  describe('login', () => {
    const loginDto: LoginDto = {
      email: 'test@example.com',
      password: 'Password123!',
    };

    it('should successfully login with valid credentials (verified user)', async () => {
      const verifiedUser = { ...mockUser, isEmailVerified: true };
      usersService.findByEmail.mockResolvedValue(verifiedUser as any);
      usersService.validatePassword.mockResolvedValue(true);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      const result = await service.login(loginDto);

      expect(usersService.findByEmail).toHaveBeenCalledWith(loginDto.email);
      expect(usersService.validatePassword).toHaveBeenCalledWith(
        verifiedUser,
        loginDto.password,
      );
      expect(result).toMatchObject({
        user: expect.objectContaining({
          id: verifiedUser.id,
          isEmailVerified: true,
        }),
        accessToken: mockTokens.accessToken,
        refreshToken: mockTokens.refreshToken,
      });
    });

    it('throws EMAIL_NOT_VERIFIED 401 with a resumeToken for unverified users', async () => {
      const unverifiedUser = { ...mockUser, isEmailVerified: false };
      usersService.findByEmail.mockResolvedValue(unverifiedUser as any);
      usersService.validatePassword.mockResolvedValue(true);
      jwtService.signAsync.mockResolvedValueOnce('mock-resume-token');

      // The HttpException body carries the structured error payload.
      await expect(
        service.login(loginDto, undefined, 'en'),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'EMAIL_NOT_VERIFIED',
          resumeToken: 'mock-resume-token',
        }),
        status: 401,
      });

      // Must not mint full access/refresh tokens on this path.
      expect(jwtService.signAsync).toHaveBeenCalledTimes(1);
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'pending_verification' }),
        expect.objectContaining({ expiresIn: '15m' }),
      );
    });

    it('should throw UnauthorizedException if user not found', async () => {
      // Arrange
      usersService.findByEmail.mockResolvedValue(null);

      // Act & Assert — pass lang='en' so i18n returns English messages
      await expect(service.login(loginDto, undefined, 'en')).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(service.login(loginDto, undefined, 'en')).rejects.toThrow(
        'Invalid credentials',
      );
      expect(usersService.validatePassword).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException if password is invalid', async () => {
      // Arrange
      usersService.findByEmail.mockResolvedValue(mockUser as any);
      usersService.validatePassword.mockResolvedValue(false);

      // Act & Assert — pass lang='en' so i18n returns English messages
      await expect(service.login(loginDto, undefined, 'en')).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(service.login(loginDto, undefined, 'en')).rejects.toThrow(
        'Invalid credentials',
      );
    });
  });

  describe('refreshToken', () => {
    const validRefreshToken = 'valid-refresh-token';
    const tokenPayload = {
      sub: mockUser.id,
      email: mockUser.email,
    };

    it('should successfully refresh tokens with valid refresh token', async () => {
      // Arrange
      jwtService.verifyAsync.mockResolvedValue(tokenPayload as any);
      usersService.findById.mockResolvedValue(mockUser as any);
      jwtService.signAsync
        .mockResolvedValueOnce('new-access-token')
        .mockResolvedValueOnce('new-refresh-token');

      // Act
      const result = await service.refreshToken(validRefreshToken);

      // Assert
      expect(jwtService.verifyAsync).toHaveBeenCalledWith(validRefreshToken, {
        secret: 'test-refresh-secret',
      });
      expect(usersService.findById).toHaveBeenCalledWith(tokenPayload.sub);
      expect(result.accessToken).toBe('new-access-token');
      expect(result.refreshToken).toBe('new-refresh-token');
    });

    it('should throw UnauthorizedException if refresh token is invalid', async () => {
      // Arrange
      jwtService.verifyAsync.mockRejectedValue(new Error('Invalid token'));

      // Act & Assert
      await expect(service.refreshToken('invalid-token')).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(service.refreshToken('invalid-token')).rejects.toThrow(
        'Invalid refresh token',
      );
    });

    it('should throw UnauthorizedException if refresh token is expired', async () => {
      // Arrange
      jwtService.verifyAsync.mockRejectedValue(new Error('Token expired'));

      // Act & Assert
      await expect(service.refreshToken(validRefreshToken)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('getProfile', () => {
    it('should return user profile', async () => {
      // Arrange
      usersService.findById.mockResolvedValue(mockUser as any);

      // Act
      const result = await service.getProfile(mockUser.id);

      // Assert
      expect(usersService.findById).toHaveBeenCalledWith(mockUser.id);
      expect(result).toEqual({
        id: mockUser.id,
        email: mockUser.email,
        name: mockUser.name,
        provider: mockUser.provider,
        profileImage: mockUser.profileImage,
        isEmailVerified: mockUser.isEmailVerified,
        isTwoFactorEnabled: mockUser.isTwoFactorEnabled,
        // V174 (P0-3): getProfile now includes the operational-admin flag
        // and the other subscription/quota fields consumed by the client.
        // mockUser has no admin role/email, so isAdmin is false.
        isAdmin: false,
        // V188: service-admin flag (env SERVICE_ADMIN_EMAILS OR DB role).
        // mockUser is neither, so false.
        isServiceAdmin: false,
        // V188: re-auth method hint. mockUser is email + 2FA off → password.
        reauthMethod: 'password',
        subscriptionTier: mockUser.subscriptionTier,
        subscriptionPlatform: mockUser.subscriptionPlatform,
        subscriptionExpiresAt: mockUser.subscriptionExpiresAt,
        subscriptionStartedAt: mockUser.subscriptionStartedAt,
        subscriptionPlanType: mockUser.subscriptionPlanType,
        aiTripsUsedThisMonth: mockUser.aiTripsUsedThisMonth,
        createdAt: mockUser.createdAt,
        updatedAt: mockUser.updatedAt,
      });
    });

    it('should throw NotFoundException if user not found', async () => {
      // Arrange
      const error = new Error('User with ID invalid-id not found');
      usersService.findById.mockRejectedValue(error);

      // Act & Assert
      await expect(service.getProfile('invalid-id')).rejects.toThrow(error);
      expect(usersService.findById).toHaveBeenCalledWith('invalid-id');
    });
  });

  describe('oauthLogin', () => {
    const oauthUser = {
      providerId: 'google-123',
      email: 'oauth@example.com',
      name: 'OAuth User',
      profileImage: 'https://example.com/image.jpg',
      provider: 'GOOGLE' as const,
    };

    it('should create new user if not exists', async () => {
      // Arrange
      usersService.findByProviderAndId.mockResolvedValue(null);
      usersService.createOrFindOAuthUser.mockResolvedValue({
        ...mockUser,
        provider: AuthProvider.GOOGLE,
        providerId: oauthUser.providerId,
      } as any);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      // Act
      const result = await service.oauthLogin(oauthUser);

      // Assert
      expect(usersService.findByProviderAndId).toHaveBeenCalledWith(
        AuthProvider.GOOGLE,
        oauthUser.providerId,
      );
      expect(usersService.createOrFindOAuthUser).toHaveBeenCalledWith({
        email: oauthUser.email,
        name: oauthUser.name,
        provider: AuthProvider.GOOGLE,
        providerId: oauthUser.providerId,
        profileImage: oauthUser.profileImage,
        isEmailVerified: true,
      });
      expect(result.user.provider).toBe(AuthProvider.GOOGLE);
    });

    it('should login existing OAuth user', async () => {
      // Arrange
      const existingOAuthUser = {
        ...mockUser,
        provider: AuthProvider.GOOGLE,
        providerId: oauthUser.providerId,
      };
      usersService.findByProviderAndId.mockResolvedValue(
        existingOAuthUser as any,
      );
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      // Act
      const result = await service.oauthLogin(oauthUser);

      // Assert
      expect(usersService.findByProviderAndId).toHaveBeenCalledWith(
        AuthProvider.GOOGLE,
        oauthUser.providerId,
      );
      expect(usersService.createOrFindOAuthUser).not.toHaveBeenCalled();
      expect(result.accessToken).toBe(mockTokens.accessToken);
    });

    it('should handle OAuth login for all providers', async () => {
      // Map uppercase provider names to lowercase AuthProvider enum values
      const providerMap: Record<string, AuthProvider> = {
        GOOGLE: AuthProvider.GOOGLE,
        APPLE: AuthProvider.APPLE,
        KAKAO: AuthProvider.KAKAO,
      };

      // Test Google
      await testOAuthProvider('GOOGLE');
      // Test Apple
      await testOAuthProvider('APPLE');
      // Test Kakao
      await testOAuthProvider('KAKAO');

      async function testOAuthProvider(provider: 'GOOGLE' | 'APPLE' | 'KAKAO') {
        usersService.findByProviderAndId.mockResolvedValue(null);
        usersService.createOrFindOAuthUser.mockResolvedValue({
          ...mockUser,
          provider: providerMap[provider],
        } as any);
        jwtService.signAsync
          .mockResolvedValueOnce(mockTokens.accessToken)
          .mockResolvedValueOnce(mockTokens.refreshToken);

        await service.oauthLogin({ ...oauthUser, provider });
        expect(usersService.findByProviderAndId).toHaveBeenCalledWith(
          providerMap[provider],
          oauthUser.providerId,
        );
      }
    });

    it('should handle Apple OAuth without email', async () => {
      // Arrange
      const appleUser = {
        providerId: 'apple-456',
        name: 'Apple User',
        provider: 'APPLE' as const,
      };
      usersService.findByProviderAndId.mockResolvedValue(null);
      usersService.createOrFindOAuthUser.mockResolvedValue({
        ...mockUser,
        email: undefined,
        provider: AuthProvider.APPLE,
        providerId: appleUser.providerId,
      } as any);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      // Act
      const result = await service.oauthLogin(appleUser);

      // Assert
      expect(usersService.createOrFindOAuthUser).toHaveBeenCalledWith({
        email: undefined,
        name: appleUser.name,
        provider: AuthProvider.APPLE,
        providerId: appleUser.providerId,
        profileImage: undefined,
        isEmailVerified: true,
      });
      expect(result.user.email).toBeNull();
    });

    it('should handle Kakao OAuth without email', async () => {
      // Arrange
      const kakaoUser = {
        providerId: 'kakao-789',
        name: 'Kakao User',
        profileImage: 'https://kakao.com/image.jpg',
        provider: 'KAKAO' as const,
      };
      usersService.findByProviderAndId.mockResolvedValue(null);
      usersService.createOrFindOAuthUser.mockResolvedValue({
        ...mockUser,
        email: undefined,
        provider: AuthProvider.KAKAO,
        providerId: kakaoUser.providerId,
        profileImage: kakaoUser.profileImage,
      } as any);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      // Act
      const result = await service.oauthLogin(kakaoUser);

      // Assert
      expect(usersService.createOrFindOAuthUser).toHaveBeenCalledWith({
        email: undefined,
        name: kakaoUser.name,
        provider: AuthProvider.KAKAO,
        providerId: kakaoUser.providerId,
        profileImage: kakaoUser.profileImage,
        isEmailVerified: true,
      });
      expect(result.user.email).toBeNull();
    });

    it('should generate tokens for OAuth login', async () => {
      // Arrange
      usersService.findByProviderAndId.mockResolvedValue(null);
      usersService.createOrFindOAuthUser.mockResolvedValue({
        ...mockUser,
        provider: AuthProvider.GOOGLE,
      } as any);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      // Act
      const result = await service.oauthLogin(oauthUser);

      // Assert
      expect(jwtService.signAsync).toHaveBeenCalledTimes(2);
      expect(result.accessToken).toBe(mockTokens.accessToken);
      expect(result.refreshToken).toBe(mockTokens.refreshToken);
    });
  });

  describe('createOAuthTempCode', () => {
    const oauthUser = {
      providerId: 'google-123',
      email: 'oauth@example.com',
      name: 'OAuth User',
      profileImage: 'https://example.com/image.jpg',
      provider: 'GOOGLE' as const,
    };

    it('should store OAuth user data in cache and return a code', async () => {
      cacheManager.set.mockResolvedValue(undefined);

      const code = await service.createOAuthTempCode(oauthUser);

      expect(code).toBeDefined();
      expect(typeof code).toBe('string');
      expect(code.length).toBeGreaterThan(0);
      expect(cacheManager.set).toHaveBeenCalledWith(
        `oauth:code:${code}`,
        JSON.stringify(oauthUser),
        60000,
      );
    });

    it('should generate unique codes for each call', async () => {
      cacheManager.set.mockResolvedValue(undefined);

      const code1 = await service.createOAuthTempCode(oauthUser);
      const code2 = await service.createOAuthTempCode(oauthUser);

      expect(code1).not.toBe(code2);
    });
  });

  describe('exchangeOAuthCode', () => {
    const oauthUser = {
      providerId: 'google-123',
      email: 'oauth@example.com',
      name: 'OAuth User',
      profileImage: 'https://example.com/image.jpg',
      provider: 'GOOGLE' as const,
    };

    it('should exchange a valid code for auth tokens', async () => {
      cacheManager.get.mockResolvedValue(JSON.stringify(oauthUser));
      cacheManager.del.mockResolvedValue(undefined);
      usersService.findByProviderAndId.mockResolvedValue(null);
      usersService.createOrFindOAuthUser.mockResolvedValue({
        ...mockUser,
        provider: AuthProvider.GOOGLE,
        providerId: oauthUser.providerId,
      } as any);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      const result = await service.exchangeOAuthCode('valid-code');

      expect(cacheManager.get).toHaveBeenCalledWith('oauth:code:valid-code');
      expect(cacheManager.del).toHaveBeenCalledWith('oauth:code:valid-code');
      expect(result.accessToken).toBe(mockTokens.accessToken);
      expect(result.refreshToken).toBe(mockTokens.refreshToken);
    });

    it('should throw UnauthorizedException for invalid code', async () => {
      cacheManager.get.mockResolvedValue(null);

      await expect(service.exchangeOAuthCode('invalid-code')).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(service.exchangeOAuthCode('invalid-code')).rejects.toThrow(
        'Invalid or expired OAuth code',
      );
      expect(cacheManager.del).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException for expired code', async () => {
      cacheManager.get.mockResolvedValue(null);

      await expect(service.exchangeOAuthCode('expired-code')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('should be one-time use — code deleted after exchange', async () => {
      cacheManager.get.mockResolvedValueOnce(JSON.stringify(oauthUser));
      cacheManager.del.mockResolvedValue(undefined);
      usersService.findByProviderAndId.mockResolvedValue(null);
      usersService.createOrFindOAuthUser.mockResolvedValue({
        ...mockUser,
        provider: AuthProvider.GOOGLE,
      } as any);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      // First exchange succeeds
      await service.exchangeOAuthCode('one-time-code');
      expect(cacheManager.del).toHaveBeenCalledWith('oauth:code:one-time-code');

      // Second attempt with same code fails (cache returns null)
      cacheManager.get.mockResolvedValueOnce(null);
      await expect(service.exchangeOAuthCode('one-time-code')).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('token generation', () => {
    it('should generate tokens with correct configuration', async () => {
      const loginDto: LoginDto = {
        email: 'test@example.com',
        password: 'Password123!',
      };
      const verifiedUser = { ...mockUser, isEmailVerified: true };
      usersService.findByEmail.mockResolvedValue(verifiedUser as any);
      usersService.validatePassword.mockResolvedValue(true);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      await service.login(loginDto);

      expect(configService.get).toHaveBeenCalledWith('jwt.secret');
      expect(configService.get).toHaveBeenCalledWith('jwt.expiresIn');
      expect(configService.get).toHaveBeenCalledWith('jwt.refreshSecret');
      expect(configService.get).toHaveBeenCalledWith('jwt.refreshExpiresIn');
    });

    it('should create tokens with user payload', async () => {
      const loginDto: LoginDto = {
        email: 'test@example.com',
        password: 'Password123!',
      };
      const verifiedUser = { ...mockUser, isEmailVerified: true };
      usersService.findByEmail.mockResolvedValue(verifiedUser as any);
      usersService.validatePassword.mockResolvedValue(true);
      jwtService.signAsync
        .mockResolvedValueOnce(mockTokens.accessToken)
        .mockResolvedValueOnce(mockTokens.refreshToken);

      await service.login(loginDto);

      const expectedPayload = {
        sub: verifiedUser.id,
        email: verifiedUser.email,
      };
      // Access token carries purpose=access (new); refresh token must NOT
      // (it uses a separate secret and is outside the purpose scheme).
      expect(jwtService.signAsync).toHaveBeenCalledWith(
        expect.objectContaining({ ...expectedPayload, purpose: 'access' }),
        expect.objectContaining({ secret: 'test-secret' }),
      );
      const refreshCall = jwtService.signAsync.mock.calls.find(
        (c: any[]) => c[1]?.secret === 'test-refresh-secret',
      );
      expect(refreshCall?.[0]).toEqual(
        expect.objectContaining(expectedPayload),
      );
      expect(refreshCall?.[0]).not.toHaveProperty('purpose');
    });

    it('should generate tokens in parallel using Promise.all', async () => {
      const loginDto: LoginDto = {
        email: 'test@example.com',
        password: 'Password123!',
      };
      const verifiedUser = { ...mockUser, isEmailVerified: true };
      usersService.findByEmail.mockResolvedValue(verifiedUser as any);
      usersService.validatePassword.mockResolvedValue(true);

      let accessTokenResolve: any;
      let refreshTokenResolve: any;
      const accessTokenPromise = new Promise((resolve) => {
        accessTokenResolve = resolve;
      });
      const refreshTokenPromise = new Promise((resolve) => {
        refreshTokenResolve = resolve;
      });

      jwtService.signAsync
        .mockReturnValueOnce(accessTokenPromise as any)
        .mockReturnValueOnce(refreshTokenPromise as any);

      // Act
      const loginPromise = service.login(loginDto);

      // Resolve tokens in parallel
      accessTokenResolve(mockTokens.accessToken);
      refreshTokenResolve(mockTokens.refreshToken);

      const result = await loginPromise;

      // Assert - login may return AuthResponse or 2FA pending; in this test user has no 2FA
      const authResult = result as AuthResponse;
      expect(authResult.accessToken).toBe(mockTokens.accessToken);
      expect(authResult.refreshToken).toBe(mockTokens.refreshToken);
      expect(jwtService.signAsync).toHaveBeenCalledTimes(2);
    });
  });

  describe('getReauthMethod', () => {
    it('2FA enabled → totp regardless of provider', () => {
      expect(service.getReauthMethod(AuthProvider.GOOGLE, true)).toBe('totp');
      expect(service.getReauthMethod(AuthProvider.EMAIL, true)).toBe('totp');
    });
    it('2FA off + email → password', () => {
      expect(service.getReauthMethod(AuthProvider.EMAIL, false)).toBe(
        'password',
      );
    });
    it('2FA off + social → setup_2fa', () => {
      expect(service.getReauthMethod(AuthProvider.GOOGLE, false)).toBe(
        'setup_2fa',
      );
      expect(service.getReauthMethod(AuthProvider.APPLE, false)).toBe(
        'setup_2fa',
      );
    });
  });

  describe('verifyReauth (re-authentication gate)', () => {
    const emailUser = {
      ...mockUser,
      id: 'admin-id',
      email: 'admin@example.com',
      provider: AuthProvider.EMAIL,
      isTwoFactorEnabled: false,
    };

    // --- password factor (2FA off, email) ---
    it('password factor: verified when password matches', async () => {
      cacheManager.get.mockResolvedValue(undefined);
      usersService.findById.mockResolvedValue(emailUser as any);
      usersService.findByEmail.mockResolvedValue(emailUser as any);
      usersService.validatePassword.mockResolvedValue(true);

      const result = await service.verifyReauth('admin-id', 'correct-pw');

      expect(result).toEqual({ verified: true });
      expect(usersService.findByEmail).toHaveBeenCalledWith(
        'admin@example.com',
      );
      expect(cacheManager.del).toHaveBeenCalledWith('reauth_attempts:admin-id');
    });

    it('password factor: wrong password → INVALID_CREDENTIALS + counter++', async () => {
      cacheManager.get.mockResolvedValue(undefined);
      usersService.findById.mockResolvedValue(emailUser as any);
      usersService.findByEmail.mockResolvedValue(emailUser as any);
      usersService.validatePassword.mockResolvedValue(false);

      await expect(service.verifyReauth('admin-id', 'wrong')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(cacheManager.set).toHaveBeenCalledWith(
        'reauth_attempts:admin-id',
        1,
        expect.any(Number),
      );
      expect(cacheManager.del).not.toHaveBeenCalled();
    });

    // --- TOTP factor (2FA on, ANY provider incl. social) ---
    it('totp factor: social account with 2FA passes via valid TOTP code', async () => {
      const socialAdmin = {
        ...mockUser,
        id: 'social-admin',
        provider: AuthProvider.GOOGLE,
        email: 'svc@example.com',
        isTwoFactorEnabled: true,
      };
      cacheManager.get.mockResolvedValue(undefined);
      usersService.findById.mockResolvedValue(socialAdmin as any);
      usersService.findByIdWithTwoFactor.mockResolvedValue({
        ...socialAdmin,
        twoFactorSecret: 'SECRET',
        twoFactorBackupCodes: [],
      } as any);
      mockVerifySync.mockReturnValue({ valid: true } as any);

      const result = await service.verifyReauth('social-admin', '123456');

      expect(result).toEqual({ verified: true });
      // Password path must NOT be touched for a 2FA account.
      expect(usersService.validatePassword).not.toHaveBeenCalled();
      expect(cacheManager.del).toHaveBeenCalledWith(
        'reauth_attempts:social-admin',
      );
    });

    it('totp factor: invalid code → INVALID_CREDENTIALS', async () => {
      const socialAdmin = {
        ...mockUser,
        id: 'social-admin',
        provider: AuthProvider.GOOGLE,
        isTwoFactorEnabled: true,
      };
      cacheManager.get.mockResolvedValue(undefined);
      usersService.findById.mockResolvedValue(socialAdmin as any);
      usersService.findByIdWithTwoFactor.mockResolvedValue({
        ...socialAdmin,
        twoFactorSecret: 'SECRET',
        twoFactorBackupCodes: [],
      } as any);
      mockVerifySync.mockReturnValue({ valid: false } as any);

      await expect(
        service.verifyReauth('social-admin', '000000'),
      ).rejects.toThrow(UnauthorizedException);
    });

    // --- setup_2fa (social, no 2FA) — the residual gap, nudged not blocked ---
    it('social account without 2FA → REAUTH_SETUP_2FA, no factor check', async () => {
      cacheManager.get.mockResolvedValue(undefined);
      usersService.findById.mockResolvedValue({
        ...mockUser,
        id: 'social-id',
        provider: AuthProvider.GOOGLE,
        isTwoFactorEnabled: false,
      } as any);

      await expect(
        service.verifyReauth('social-id', 'anything'),
      ).rejects.toThrow(UnauthorizedException);
      expect(usersService.findByEmail).not.toHaveBeenCalled();
      expect(usersService.findByIdWithTwoFactor).not.toHaveBeenCalled();
    });

    it('locks out after too many failed attempts', async () => {
      cacheManager.get.mockResolvedValue(10);
      usersService.findById.mockResolvedValue(emailUser as any);

      await expect(
        service.verifyReauth('admin-id', 'correct-pw'),
      ).rejects.toThrow();
      expect(usersService.validatePassword).not.toHaveBeenCalled();
    });
  });
});

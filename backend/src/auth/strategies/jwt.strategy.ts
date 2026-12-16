import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { UsersService } from '../../users/users.service';
import {
  JWT_PURPOSE,
  JWT_SCOPE_PENDING_VERIFICATION,
  JwtPurpose,
} from '../constants/auth-error-codes';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('jwt.secret')!,
    });
  }

  async validate(payload: {
    sub: string;
    email: string;
    scope?: string;
    type?: string;
    purpose?: string;
  }) {
    // Use the non-throwing lookup so a token whose subject no longer exists
    // (e.g. deleted account still holding a valid access token) returns 401
    // Unauthorized — not the 404 that findById would throw. The 401 lets the
    // client's interceptor refresh/clear tokens and log out cleanly.
    const user = await this.usersService.findByIdOrNull(payload.sub);
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    // Resolve a single effective `purpose`. New tokens carry it explicitly;
    // older tokens are mapped from the legacy `type`/`scope` markers, and a
    // token with none (every access token issued before this change) is
    // treated as ACCESS for backward compatibility. Guards enforce this with a
    // default-deny allowlist so a 2FA-challenge / resume token cannot be used
    // as a full access token.
    const purpose: JwtPurpose =
      (payload.purpose as JwtPurpose | undefined) ??
      (payload.type === '2fa-pending'
        ? JWT_PURPOSE.TWO_FACTOR_CHALLENGE
        : payload.scope === JWT_SCOPE_PENDING_VERIFICATION
          ? JWT_PURPOSE.PENDING_VERIFICATION
          : JWT_PURPOSE.ACCESS);
    return {
      userId: payload.sub,
      email: payload.email,
      isEmailVerified: user.isEmailVerified,
      // V112 fix #3: propagate scope so PendingVerificationGuard / normal
      // auth guards can distinguish resume tokens from full access tokens.
      scope: payload.scope,
      purpose,
    };
  }
}

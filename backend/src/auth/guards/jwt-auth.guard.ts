import { Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { JWT_PURPOSE } from '../constants/auth-error-codes';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  handleRequest<TUser = { purpose?: string }>(
    err: unknown,
    user: TUser | false,
    _info: unknown,
  ): TUser {
    if (err || !user) {
      throw (
        (err as Error) || new UnauthorizedException('Authentication required')
      );
    }
    // Default-deny on token purpose: only a full ACCESS token unlocks normal
    // endpoints. This rejects both 2FA-challenge tokens (the CRITICAL 2FA
    // bypass — a 2fa-pending token was previously accepted here) and
    // pending-verification resume tokens. JwtStrategy maps a legacy token with
    // no explicit purpose to ACCESS, so tokens issued before this change still
    // work.
    const purpose = (user as { purpose?: string }).purpose;
    if (purpose !== JWT_PURPOSE.ACCESS) {
      throw new UnauthorizedException(
        'This endpoint requires a full access token',
      );
    }
    return user;
  }
}

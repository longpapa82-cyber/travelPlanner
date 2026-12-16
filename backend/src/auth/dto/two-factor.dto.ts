import { IsString, Length, Matches } from 'class-validator';

// TOTP is a 6-digit numeric code. Backup codes are generated as
// randomBytes(5).toString('hex') → 10 hex chars (see auth.service generateBackupCodes).
// Accept either form explicitly so a valid backup code is not rejected at the
// DTO boundary before verifyTwoFactorLogin() ever runs.
const TOTP_OR_BACKUP = /^(?:\d{6}|[A-Fa-f0-9]{10})$/;

export class VerifyTwoFactorDto {
  // Enable/disable/management flows use TOTP only (6 numeric digits).
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be a 6-digit TOTP' })
  code: string;
}

export class TwoFactorLoginDto {
  // Login/re-auth accept a 6-digit TOTP or a 10-char hex backup code.
  @IsString()
  @Length(6, 10)
  @Matches(TOTP_OR_BACKUP, {
    message: 'code must be a 6-digit TOTP or a 10-character backup code',
  })
  code: string;
}

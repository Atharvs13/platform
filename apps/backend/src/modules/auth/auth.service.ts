import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { createHash, createHmac, randomUUID } from 'crypto';
import { RedisService } from '../../redis/redis.service';
import { RequestOtpDto, VerifyOtpDto } from './dto/auth.dto';
import { JwtPayload } from './strategies/jwt.strategy';
import { OTP_AUTH_PROVIDER, OtpAuthProvider } from './providers/otp-auth.provider';

export function hashValue(value: string): string {
  return createHash('sha256').update(value.trim()).digest('hex');
}

const E164_REGEX = /^\+[1-9]\d{7,14}$/;

/**
 * Supabase phone auth requires E.164 (leading "+", country code). Normalising once means the same
 * person can never end up with two accounts because of formatting differences.
 */
export function normalizePhone(phone: string): string {
  const normalized = (phone ?? '').trim();
  if (!E164_REGEX.test(normalized)) {
    throw new BadRequestException(
      'Phone number must be in international E.164 format, e.g. +919822000001',
    );
  }
  return normalized;
}

/**
 * Lookup key for a phone number. Keyed HMAC, not a bare SHA-256: the phone-number space is small
 * enough to enumerate, so an unkeyed hash would be reversible from a leaked database.
 */
export function hashPhone(phone: string, pepper: string): string {
  return createHmac('sha256', pepper).update(normalizePhone(phone)).digest('hex');
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const last4 = digits.slice(-4).padStart(4, 'X');
  return `+91-XXXXXX${last4}`;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly redisService: RedisService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    @Inject(OTP_AUTH_PROVIDER) private readonly otpProvider: OtpAuthProvider,
  ) {}

  private phoneHash(phone: string): string {
    const pepper = this.configService.get<string>('PHONE_HASH_PEPPER');
    if (!pepper) {
      throw new Error('PHONE_HASH_PEPPER is not configured');
    }
    return hashPhone(phone, pepper);
  }

  /**
   * An OTP (a real, billed SMS) is only dispatched when the number can actually complete sign-in:
   *  - unknown number: allowed for passenger/driver (self-registration), never for admin
   *  - known number: only for its own role and only while the account is active
   * The HTTP response is identical either way, so this cannot be used to probe who is registered.
   */
  private async isEligibleForOtp(phoneHash: string, role: string): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT role, is_active FROM users WHERE phone_hash = $1 LIMIT 1`,
      [phoneHash],
    );
    const user = rows[0];
    if (!user) {
      return role !== 'admin';
    }
    return Boolean(user.is_active) && user.role === role;
  }

  async requestOtp(dto: RequestOtpDto): Promise<{
    provider: 'supabase' | 'dev_mock';
    message: string;
    expiresInSeconds: number;
    resendAfterSeconds: number;
    demoOtp?: string;
  }> {
    const phone = normalizePhone(dto.phone);
    const phoneHash = this.phoneHash(phone);
    const expirySeconds = this.configService.get<number>('OTP_EXPIRY_SECONDS', 300);
    const resendCooldown = this.configService.get<number>('OTP_RESEND_COOLDOWN_SECONDS', 60);

    const cooldownKey = `otp:cooldown:${dto.role}:${phoneHash}`;
    const remaining = await this.redisService.ttl(cooldownKey);
    if (remaining > 0) {
      throw new HttpException(
        `Please wait ${remaining}s before requesting another OTP`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const hourlyKey = `otp:hourly:${dto.role}:${phoneHash}`;
    const hourlyCount = await this.redisService.incrWithTtl(hourlyKey, 3600);
    if (hourlyCount > 5) {
      throw new HttpException(
        'Too many OTP requests for this phone number. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const eligible = await this.isEligibleForOtp(phoneHash, dto.role);
    const sendResult: { provider: 'supabase' | 'dev_mock'; message: string; demoOtp?: string } =
      eligible
        ? await this.otpProvider.sendOtp(phone, dto.role, phoneHash)
        : {
            provider: this.otpProvider.mode,
            message: 'If this number can sign in with this role, an OTP has been sent by SMS.',
          };
    // Cooldown applies either way so the response behaves identically for every number.
    await this.redisService.setWithTtl(cooldownKey, '1', resendCooldown);
    await this.redisService.del(`otp:attempts:${dto.role}:${phoneHash}`);

    return {
      provider: sendResult.provider,
      message: sendResult.message,
      expiresInSeconds: expirySeconds,
      resendAfterSeconds: resendCooldown,
      ...(sendResult.demoOtp ? { demoOtp: sendResult.demoOtp } : {}),
    };
  }

  async verifyOtp(dto: VerifyOtpDto) {
    const phone = normalizePhone(dto.phone);
    const phoneHash = this.phoneHash(phone);
    const attemptsKey = `otp:attempts:${dto.role}:${phoneHash}`;
    const maxAttempts = this.configService.get<number>('OTP_MAX_VERIFY_ATTEMPTS', 5);
    const expirySeconds = this.configService.get<number>('OTP_EXPIRY_SECONDS', 300);

    const attempts = await this.redisService.incrWithTtl(attemptsKey, expirySeconds);
    if (attempts > maxAttempts) {
      throw new HttpException(
        'Maximum OTP verification attempts exceeded. Request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const verifyResult = await this.otpProvider.verifyOtp(
      phone,
      dto.otp,
      dto.role,
      phoneHash,
    );
    await this.redisService.del(attemptsKey);

    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      const existing = await qr.query(
        `SELECT id, role, full_name, phone_masked, is_active, supabase_auth_id
         FROM users WHERE phone_hash = $1 LIMIT 1`,
        [phoneHash],
      );

      let user = existing[0];
      if (user) {
        if (!user.is_active) {
          throw new ForbiddenException('Account is deactivated');
        }
        if (user.role !== dto.role) {
          throw new ForbiddenException(`Phone is registered as ${user.role}, not ${dto.role}`);
        }
        await qr.query(
          `UPDATE users
           SET otp_verified_at = NOW(),
               last_login_at = NOW(),
               supabase_auth_id = COALESCE(supabase_auth_id, $2),
               updated_at = NOW()
           WHERE id = $1`,
          [user.id, verifyResult.supabaseAuthId || null],
        );
      } else {
        if (dto.role === 'admin') {
          throw new ForbiddenException('Admin accounts cannot self-register via OTP');
        }
        const masked = maskPhone(phone);
        const fullName =
          dto.fullName?.trim() || (dto.role === 'driver' ? 'New Driver' : 'New Passenger');
        const gender = dto.gender || 'unspecified';

        const inserted = await qr.query(
          `INSERT INTO users (
             role, phone_hash, phone_masked, full_name, gender, is_simulated,
             supabase_auth_id, otp_verified_at, last_login_at
           )
           VALUES ($1, $2, $3, $4, $5, false, $6, NOW(), NOW())
           RETURNING id, role, full_name, phone_masked, is_active, supabase_auth_id`,
          [dto.role, phoneHash, masked, fullName, gender, verifyResult.supabaseAuthId || null],
        );
        user = inserted[0];

        if (dto.role === 'passenger') {
          await qr.query(`INSERT INTO passenger_profiles (user_id) VALUES ($1)`, [user.id]);
        } else if (dto.role === 'driver') {
          const tempLicense = `MH12-PENDING-${user.id.slice(0, 8).toUpperCase()}`;
          await qr.query(
            `INSERT INTO driver_profiles (user_id, license_number) VALUES ($1, $2)`,
            [user.id, tempLicense],
          );
        }
      }

      const payload: JwtPayload = {
        sub: user.id,
        role: user.role,
        fullName: user.full_name,
        phoneMasked: user.phone_masked,
        supabaseAuthId: verifyResult.supabaseAuthId || user.supabase_auth_id || null,
      };
      const tokens = this.issueTokens(payload);

      // Persist only SHA-256 hash of refresh token for rotation/revocation
      await qr.query(
        `UPDATE users SET refresh_token_hash = $2, updated_at = NOW() WHERE id = $1`,
        [user.id, hashValue(tokens.refreshToken)],
      );

      await qr.commitTransaction();

      return {
        user: {
          id: user.id,
          role: user.role,
          fullName: user.full_name,
          phoneMasked: user.phone_masked,
        },
        ...tokens,
      };
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  async refresh(refreshToken: string) {
    if (!refreshToken) {
      throw new BadRequestException('Refresh token is required');
    }
    let decoded: JwtPayload;
    try {
      decoded = await this.jwtService.verifyAsync<JwtPayload>(refreshToken, {
        secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const tokenHash = hashValue(refreshToken);
    const rows = await this.dataSource.query(
      `SELECT id, role, full_name, phone_masked, is_active, refresh_token_hash, supabase_auth_id
       FROM users WHERE id = $1 LIMIT 1`,
      [decoded.sub],
    );
    const user = rows[0];
    if (!user || !user.is_active || user.refresh_token_hash !== tokenHash) {
      throw new UnauthorizedException('Refresh session revoked or invalid');
    }

    const payload: JwtPayload = {
      sub: user.id,
      role: user.role,
      fullName: user.full_name,
      phoneMasked: user.phone_masked,
      supabaseAuthId: user.supabase_auth_id || null,
    };
    const tokens = this.issueTokens(payload);
    await this.dataSource.query(
      `UPDATE users SET refresh_token_hash = $2, updated_at = NOW() WHERE id = $1`,
      [user.id, hashValue(tokens.refreshToken)],
    );
    return tokens;
  }

  private issueTokens(payload: JwtPayload) {
    // A unique jti per token: without it two tokens minted in the same second are byte-identical,
    // so "rotating" a refresh token would hand back the very token being replaced.
    const accessToken = this.jwtService.sign(payload, {
      jwtid: randomUUID(),
      secret: this.configService.get<string>('JWT_ACCESS_SECRET'),
      expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '15m'),
    });
    const refreshToken = this.jwtService.sign(payload, {
      jwtid: randomUUID(),
      secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
      expiresIn: this.configService.get<string>('JWT_REFRESH_EXPIRES_IN', '7d'),
    });
    return { accessToken, refreshToken };
  }
}

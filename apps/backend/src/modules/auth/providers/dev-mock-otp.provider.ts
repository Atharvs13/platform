import { ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../../redis/redis.service';
import { OtpAuthProvider, SendOtpResult, VerifyOtpResult } from './otp-auth.provider';

const DEV_MOCK_OTP_CODE = '123456';

@Injectable()
export class DevMockOtpProvider implements OtpAuthProvider {
  readonly mode = 'dev_mock' as const;

  constructor(
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
  ) {
    const nodeEnv = this.configService.get<string>('NODE_ENV');
    if (nodeEnv !== 'development' && nodeEnv !== 'test') {
      throw new Error(
        'DevMockOtpProvider can only be initialized when NODE_ENV is "development" or "test".',
      );
    }
  }

  async sendOtp(_phone: string, role: string, phoneHash: string): Promise<SendOtpResult> {
    this.assertNotAdmin(role);
    const ttl = this.configService.get<number>('OTP_EXPIRY_SECONDS', 300);
    await this.redisService.setWithTtl(`otp:${role}:${phoneHash}`, DEV_MOCK_OTP_CODE, ttl);
    return {
      provider: 'dev_mock',
      message: 'OTP generated (development mock mode only)',
      demoOtp: DEV_MOCK_OTP_CODE,
    };
  }

  async verifyOtp(
    _phone: string,
    otp: string,
    role: string,
    phoneHash: string,
  ): Promise<VerifyOtpResult> {
    this.assertNotAdmin(role);
    const key = `otp:${role}:${phoneHash}`;
    const storedOtp = await this.redisService.get(key);
    if (!storedOtp || storedOtp !== otp) {
      throw new UnauthorizedException('Invalid or expired OTP');
    }
    await this.redisService.del(key);
    return { verified: true };
  }

  /** A fixed, publicly documented code must never be able to open an admin session. */
  private assertNotAdmin(role: string): void {
    if (role === 'admin') {
      throw new ForbiddenException(
        'Admin sign-in requires real SMS OTP (AUTH_MODE=supabase); the development mock is disabled for admins.',
      );
    }
  }
}

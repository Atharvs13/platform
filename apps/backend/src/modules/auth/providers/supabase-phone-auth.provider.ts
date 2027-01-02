import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { OtpAuthProvider, SendOtpResult, VerifyOtpResult } from './otp-auth.provider';

@Injectable()
export class SupabasePhoneAuthProvider implements OtpAuthProvider {
  readonly mode = 'supabase' as const;
  private readonly client: SupabaseClient;

  constructor(private readonly configService: ConfigService) {
    const supabaseUrl = this.configService.get<string>('SUPABASE_URL')?.trim();
    const apiKey =
      this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY')?.trim() ||
      this.configService.get<string>('SUPABASE_ANON_KEY')?.trim();

    if (!supabaseUrl || !apiKey) {
      throw new Error(
        'SupabasePhoneAuthProvider requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ANON_KEY).',
      );
    }

    this.client = createClient(supabaseUrl, apiKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }

  async sendOtp(phone: string): Promise<SendOtpResult> {
    const { error } = await this.client.auth.signInWithOtp({
      phone,
      options: { shouldCreateUser: true },
    });

    if (error) {
      throw new ServiceUnavailableException(`SMS OTP dispatch failed: ${error.message}`);
    }

    return {
      provider: 'supabase',
      message: 'OTP sent to your mobile number via SMS',
    };
  }

  async verifyOtp(phone: string, otp: string): Promise<VerifyOtpResult> {
    const { data, error } = await this.client.auth.verifyOtp({
      phone,
      token: otp,
      type: 'sms',
    });

    if (error || !data?.user) {
      throw new UnauthorizedException(error?.message || 'Invalid or expired OTP');
    }

    return {
      verified: true,
      supabaseAuthId: data.user.id,
    };
  }
}

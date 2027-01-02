export const OTP_AUTH_PROVIDER = 'OTP_AUTH_PROVIDER';

export interface SendOtpResult {
  provider: 'supabase' | 'dev_mock';
  message: string;
  demoOtp?: string;
}

export interface VerifyOtpResult {
  verified: boolean;
  supabaseAuthId?: string;
}

export interface OtpAuthProvider {
  readonly mode: 'supabase' | 'dev_mock';
  sendOtp(phone: string, role: string, phoneHash: string): Promise<SendOtpResult>;
  verifyOtp(phone: string, otp: string, role: string, phoneHash: string): Promise<VerifyOtpResult>;
}

import { BadRequestException, ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthService, hashPhone, hashValue, maskPhone, normalizePhone } from './auth.service';
import { OtpAuthProvider } from './providers/otp-auth.provider';

const PEPPER = 'unit-test-pepper-0123456789abcdef0123456789';

describe('AuthService (unit)', () => {
  const mockRedis = {
    setWithTtl: jest.fn(),
    get: jest.fn(),
    del: jest.fn(),
    ttl: jest.fn(),
    incrWithTtl: jest.fn(),
  };

  const mockJwt = {
    sign: jest.fn().mockReturnValue('mock.jwt.token'),
    verifyAsync: jest.fn(),
  };

  const mockConfig = {
    get: jest.fn((key: string, def?: unknown) => {
      if (key === 'JWT_ACCESS_SECRET') return 'test_access_secret_1234567890123456';
      if (key === 'JWT_REFRESH_SECRET') return 'test_refresh_secret_1234567890123456';
      if (key === 'OTP_EXPIRY_SECONDS') return 300;
      if (key === 'OTP_RESEND_COOLDOWN_SECONDS') return 60;
      if (key === 'OTP_MAX_VERIFY_ATTEMPTS') return 5;
      if (key === 'PHONE_HASH_PEPPER') return PEPPER;
      return def;
    }),
  };

  const mockOtpProvider: jest.Mocked<OtpAuthProvider> = {
    mode: 'supabase',
    sendOtp: jest.fn(),
    verifyOtp: jest.fn(),
  };

  const mockQr = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    query: jest.fn(),
  };

  const mockDataSource = {
    createQueryRunner: jest.fn().mockReturnValue(mockQr),
    query: jest.fn(),
  };

  let service: AuthService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRedis.ttl.mockResolvedValue(-2);
    mockRedis.incrWithTtl.mockResolvedValue(1);
    mockDataSource.query.mockResolvedValue([]);
    service = new AuthService(
      mockDataSource as never,
      mockRedis as never,
      mockJwt as unknown as JwtService,
      mockConfig as unknown as ConfigService,
      mockOtpProvider,
    );
  });

  it('hashes and masks phone numbers without exposing raw phone', () => {
    const phone = '+919822000001';
    expect(hashPhone(phone, PEPPER)).toHaveLength(64);
    expect(maskPhone(phone)).toBe('+91-XXXXXX0001');
  });

  describe('phone identity', () => {
    it('keys the hash with a server-side pepper so it cannot be brute-forced from the phone space', () => {
      const phone = '+919822000001';
      expect(hashPhone(phone, PEPPER)).not.toBe(hashValue(phone)); // not a bare SHA-256
      expect(hashPhone(phone, PEPPER)).not.toBe(hashPhone(phone, PEPPER + 'x'));
      expect(hashPhone(phone, PEPPER)).toBe(hashPhone(phone, PEPPER)); // deterministic lookup key
    });

    it('normalises surrounding whitespace so one person maps to one account', () => {
      expect(normalizePhone('  +919822000001 ')).toBe('+919822000001');
      expect(hashPhone(' +919822000001', PEPPER)).toBe(hashPhone('+919822000001', PEPPER));
    });

    it.each(['9822000001', '919822000001', '+0919822000001', '+91-9822000001', 'abc', ''])(
      'rejects %p because Supabase requires E.164 with a leading +',
      (bad) => {
        expect(() => normalizePhone(bad)).toThrow(BadRequestException);
      },
    );
  });

  describe('OTP dispatch eligibility (no SMS cost / no enumeration)', () => {
    it('does not send an SMS for an admin OTP when no admin owns that number', async () => {
      mockDataSource.query.mockResolvedValue([]);
      const res = await service.requestOtp({ phone: '+919899999999', role: 'admin' });
      expect(mockOtpProvider.sendOtp).not.toHaveBeenCalled();
      expect(res.message).toMatch(/if this number/i);
      expect(res.resendAfterSeconds).toBe(60);
      // cooldown still applies, so response timing/behaviour is uniform
      expect(mockRedis.setWithTtl).toHaveBeenCalledWith(
        expect.stringContaining('otp:cooldown:admin:'),
        '1',
        60,
      );
    });

    it('does not send an SMS when the number is registered under a different role', async () => {
      mockDataSource.query.mockResolvedValue([{ role: 'driver', is_active: true }]);
      await service.requestOtp({ phone: '+919822000001', role: 'passenger' });
      expect(mockOtpProvider.sendOtp).not.toHaveBeenCalled();
    });

    it('does not send an SMS to a deactivated account', async () => {
      mockDataSource.query.mockResolvedValue([{ role: 'passenger', is_active: false }]);
      await service.requestOtp({ phone: '+919822000001', role: 'passenger' });
      expect(mockOtpProvider.sendOtp).not.toHaveBeenCalled();
    });

    it('sends an OTP to an existing admin', async () => {
      mockDataSource.query.mockResolvedValue([{ role: 'admin', is_active: true }]);
      mockOtpProvider.sendOtp.mockResolvedValue({ provider: 'supabase', message: 'sent' });
      await service.requestOtp({ phone: '+919899999999', role: 'admin' });
      expect(mockOtpProvider.sendOtp).toHaveBeenCalledTimes(1);
    });

    it('sends an OTP to a brand-new passenger (self-registration)', async () => {
      mockDataSource.query.mockResolvedValue([]);
      mockOtpProvider.sendOtp.mockResolvedValue({ provider: 'supabase', message: 'sent' });
      await service.requestOtp({ phone: '+919822000002', role: 'passenger' });
      expect(mockOtpProvider.sendOtp).toHaveBeenCalledTimes(1);
    });
  });

  it('delegates OTP dispatch to configured provider and sets resend cooldown', async () => {
    mockOtpProvider.sendOtp.mockResolvedValue({
      provider: 'supabase',
      message: 'OTP sent to your mobile number via SMS',
    });

    const res = await service.requestOtp({ phone: '+919822000001', role: 'passenger' });
    expect(mockOtpProvider.sendOtp).toHaveBeenCalledTimes(1);
    expect(res.provider).toBe('supabase');
    expect(res.message).toBe('OTP sent to your mobile number via SMS');
    expect(res.resendAfterSeconds).toBe(60);
    expect(res.demoOtp).toBeUndefined();
    expect(mockRedis.setWithTtl).toHaveBeenCalledWith(
      expect.stringContaining('otp:cooldown:passenger:'),
      '1',
      60,
    );
  });

  it('enforces resend cooldown with HTTP 429', async () => {
    mockRedis.ttl.mockResolvedValue(42);
    await expect(
      service.requestOtp({ phone: '+919822000001', role: 'passenger' }),
    ).rejects.toThrow(HttpException);
    expect(mockOtpProvider.sendOtp).not.toHaveBeenCalled();
  });

  it('enforces max OTP verification attempts with HTTP 429', async () => {
    mockRedis.incrWithTtl.mockResolvedValue(6);
    await expect(
      service.verifyOtp({ phone: '+919822000001', role: 'passenger', otp: '111111' }),
    ).rejects.toThrow(HttpException);
    expect(mockOtpProvider.verifyOtp).not.toHaveBeenCalled();
  });

  it('blocks admin self-registration even after valid OTP', async () => {
    mockOtpProvider.verifyOtp.mockResolvedValue({ verified: true, supabaseAuthId: 'sb-1' });
    mockQr.query.mockResolvedValueOnce([]); // no existing user
    await expect(
      service.verifyOtp({ phone: '+919899999999', role: 'admin', otp: '654321' }),
    ).rejects.toThrow(ForbiddenException);
    expect(mockQr.rollbackTransaction).toHaveBeenCalled();
  });

  it('issues tokens, stores supabaseAuthId and hashes refresh token', async () => {
    mockOtpProvider.verifyOtp.mockResolvedValue({ verified: true, supabaseAuthId: 'sb-uuid-1' });
    mockQr.query.mockResolvedValueOnce([
      {
        id: 'usr-1',
        role: 'passenger',
        full_name: 'Aarav Kulkarni',
        phone_masked: '+91-XXXXXX0001',
        is_active: true,
        supabase_auth_id: null,
      },
    ]);

    const res = await service.verifyOtp({
      phone: '+919822000001',
      role: 'passenger',
      otp: '654321',
    });

    expect(res.accessToken).toBe('mock.jwt.token');
    expect(res.user.role).toBe('passenger');
    expect(mockQr.query).toHaveBeenCalledWith(
      expect.stringContaining('refresh_token_hash'),
      ['usr-1', hashValue('mock.jwt.token')],
    );
    expect(mockQr.commitTransaction).toHaveBeenCalled();
  });

  it('rejects revoked refresh token', async () => {
    mockJwt.verifyAsync.mockResolvedValue({ sub: 'usr-1', role: 'passenger' });
    mockDataSource.query.mockResolvedValue([
      {
        id: 'usr-1',
        is_active: true,
        refresh_token_hash: hashValue('different-token'),
      },
    ]);
    await expect(service.refresh('old-token')).rejects.toThrow(UnauthorizedException);
  });

  it('gives every issued refresh token a unique jti so rotation really invalidates the old one', async () => {
    mockJwt.verifyAsync.mockResolvedValue({ sub: 'usr-1', role: 'passenger' });
    mockDataSource.query
      .mockResolvedValueOnce([
        { id: 'usr-1', role: 'passenger', full_name: 'A', phone_masked: 'x', is_active: true, refresh_token_hash: hashValue('t1'), supabase_auth_id: null },
      ])
      .mockResolvedValueOnce([]) // UPDATE refresh_token_hash
      .mockResolvedValueOnce([
        { id: 'usr-1', role: 'passenger', full_name: 'A', phone_masked: 'x', is_active: true, refresh_token_hash: hashValue('t2'), supabase_auth_id: null },
      ])
      .mockResolvedValue([]);

    await service.refresh('t1');
    await service.refresh('t2');

    const refreshSignOptions = mockJwt.sign.mock.calls
      .map((c) => c[1] as { secret?: string; jwtid?: string })
      .filter((o) => o.secret === 'test_refresh_secret_1234567890123456');
    expect(refreshSignOptions).toHaveLength(2);
    const ids = refreshSignOptions.map((o) => o.jwtid);
    expect(ids.every((id) => typeof id === 'string' && id.length >= 32)).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });
});

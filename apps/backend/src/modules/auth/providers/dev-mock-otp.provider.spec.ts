import { ConfigService } from '@nestjs/config';
import { ForbiddenException } from '@nestjs/common';
import { DevMockOtpProvider } from './dev-mock-otp.provider';

describe('DevMockOtpProvider (unit)', () => {
  const store = new Map<string, string>();
  const redis = {
    setWithTtl: jest.fn(async (k: string, v: string) => void store.set(k, v)),
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    del: jest.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
  };
  const config = (nodeEnv: string) =>
    ({ get: (k: string, d?: unknown) => (k === 'NODE_ENV' ? nodeEnv : d) }) as unknown as ConfigService;

  beforeEach(() => store.clear());

  it('refuses to construct outside development/test (production and staging)', () => {
    for (const env of ['production', 'staging', '']) {
      expect(() => new DevMockOtpProvider(redis as never, config(env))).toThrow(/development|test/i);
    }
  });

  it('can never authenticate an admin: admin sessions require a real SMS OTP', async () => {
    const provider = new DevMockOtpProvider(redis as never, config('development'));
    await expect(provider.sendOtp('+919899999999', 'admin', 'h')).rejects.toThrow(ForbiddenException);
    await expect(provider.verifyOtp('+919899999999', '123456', 'admin', 'h')).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('issues the fixed dev code for passenger and driver in development', async () => {
    const provider = new DevMockOtpProvider(redis as never, config('test'));
    const sent = await provider.sendOtp('+919822000001', 'passenger', 'h1');
    expect(sent.demoOtp).toBe('123456');
    await expect(provider.verifyOtp('+919822000001', '123456', 'passenger', 'h1')).resolves.toEqual({
      verified: true,
    });
    // single use
    await expect(provider.verifyOtp('+919822000001', '123456', 'passenger', 'h1')).rejects.toThrow();
  });
});

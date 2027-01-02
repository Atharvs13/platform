import { buildSslConfig, buildTypeOrmConfig, resolveAuthMode, validateStartupEnv } from './env.config';

describe('env.config (unit)', () => {
  const validJwt = 'a'.repeat(32);

  it('blocks AUTH_MODE=dev_mock in production', () => {
    expect(() =>
      resolveAuthMode({ NODE_ENV: 'production', AUTH_MODE: 'dev_mock' }),
    ).toThrow(/forbidden/i);
  });

  it('fails closed: defaults to supabase when AUTH_MODE is unset, even in development', () => {
    expect(resolveAuthMode({ NODE_ENV: 'development' })).toBe('supabase');
    expect(resolveAuthMode({})).toBe('supabase');
  });

  it('allows dev_mock only when NODE_ENV is explicitly development or test', () => {
    expect(resolveAuthMode({ NODE_ENV: 'development', AUTH_MODE: 'dev_mock' })).toBe('dev_mock');
    expect(resolveAuthMode({ NODE_ENV: 'test', AUTH_MODE: 'dev_mock' })).toBe('dev_mock');
    expect(() => resolveAuthMode({ AUTH_MODE: 'dev_mock' })).toThrow(/NODE_ENV/);
    expect(() => resolveAuthMode({ NODE_ENV: 'staging', AUTH_MODE: 'dev_mock' })).toThrow(/NODE_ENV/);
  });

  it('defaults to supabase mode in production', () => {
    expect(resolveAuthMode({ NODE_ENV: 'production' })).toBe('supabase');
  });

  it('requires SUPABASE_URL and key when AUTH_MODE=supabase', () => {
    expect(() =>
      validateStartupEnv({
        NODE_ENV: 'production',
        AUTH_MODE: 'supabase',
        JWT_ACCESS_SECRET: validJwt,
        JWT_REFRESH_SECRET: validJwt,
        PHONE_HASH_PEPPER: validJwt,
        DATABASE_URL: 'postgresql://postgres:pw@db.example.supabase.co:5432/postgres',
      }),
    ).toThrow(/SUPABASE_URL/);
  });

  it('requires SUPABASE_ANON_KEY for phone OTP (service-role key alone is not accepted)', () => {
    expect(() =>
      validateStartupEnv({
        NODE_ENV: 'production',
        AUTH_MODE: 'supabase',
        JWT_ACCESS_SECRET: validJwt,
        JWT_REFRESH_SECRET: validJwt,
        PHONE_HASH_PEPPER: validJwt,
        DATABASE_URL: 'postgresql://postgres:pw@db.example.supabase.co:5432/postgres',
        SUPABASE_URL: 'https://abc.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
      }),
    ).toThrow(/SUPABASE_ANON_KEY/);
  });

  it('requires a PHONE_HASH_PEPPER of at least 32 chars', () => {
    const base = {
      NODE_ENV: 'development',
      AUTH_MODE: 'dev_mock',
      JWT_ACCESS_SECRET: validJwt,
      JWT_REFRESH_SECRET: validJwt,
    };
    expect(() => validateStartupEnv(base)).toThrow(/PHONE_HASH_PEPPER/);
    expect(() => validateStartupEnv({ ...base, PHONE_HASH_PEPPER: 'short' })).toThrow(/PHONE_HASH_PEPPER/);
    expect(() => validateStartupEnv({ ...base, PHONE_HASH_PEPPER: validJwt })).not.toThrow();
  });

  it('rejects weak JWT secrets', () => {
    expect(() =>
      validateStartupEnv({
        NODE_ENV: 'development',
        AUTH_MODE: 'dev_mock',
        JWT_ACCESS_SECRET: 'short',
        JWT_REFRESH_SECRET: validJwt,
      }),
    ).toThrow(/JWT_ACCESS_SECRET/);
  });

  it('configures SSL automatically for Supabase DATABASE_URL', () => {
    expect(buildSslConfig(undefined, true)).toEqual({ rejectUnauthorized: false });
    expect(buildSslConfig('verify-full', true)).toEqual({ rejectUnauthorized: true });
    expect(buildSslConfig('disable', false)).toBe(false);

    const cfg = buildTypeOrmConfig({
      DATABASE_URL: 'postgresql://postgres:pw@db.example.supabase.co:5432/postgres',
      DB_SSL_MODE: 'verify-full',
      DB_POOL_MAX: '15',
    }) as { url: string; ssl: { rejectUnauthorized: boolean }; extra: { max: number } };
    expect(cfg.url).toContain('supabase.co');
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true });
    expect(cfg.extra.max).toBe(15);
  });
});

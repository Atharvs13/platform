import { TypeOrmModuleOptions } from '@nestjs/typeorm';

export type AuthMode = 'supabase' | 'dev_mock';
export type DbSslMode = 'disable' | 'require' | 'verify-full';

/**
 * Auth mode resolution is FAIL-CLOSED:
 *  - Unset AUTH_MODE always means real Supabase phone auth.
 *  - The development mock OTP is only reachable when AUTH_MODE=dev_mock is set explicitly
 *    AND NODE_ENV is explicitly "development" or "test". A deployment that forgets NODE_ENV
 *    therefore cannot silently fall back to a mock OTP.
 */
export function resolveAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  const rawMode = (env.AUTH_MODE || 'supabase').trim();

  if (rawMode !== 'supabase' && rawMode !== 'dev_mock') {
    throw new Error(`Invalid AUTH_MODE "${rawMode}". Must be "supabase" or "dev_mock".`);
  }
  if (rawMode === 'dev_mock') {
    const nodeEnv = env.NODE_ENV;
    if (nodeEnv !== 'development' && nodeEnv !== 'test') {
      throw new Error(
        'AUTH_MODE=dev_mock requires NODE_ENV to be explicitly "development" or "test" ' +
          `(got ${nodeEnv ? `"${nodeEnv}"` : 'unset'}). It is forbidden in production/staging.`,
      );
    }
  }
  return rawMode;
}

export function validateStartupEnv(env: NodeJS.ProcessEnv = process.env): void {
  const nodeEnv = env.NODE_ENV || 'development';
  const authMode = resolveAuthMode(env);

  if (!env.JWT_ACCESS_SECRET || env.JWT_ACCESS_SECRET.length < 32) {
    throw new Error('JWT_ACCESS_SECRET must be set and at least 32 characters long.');
  }
  if (!env.JWT_REFRESH_SECRET || env.JWT_REFRESH_SECRET.length < 32) {
    throw new Error('JWT_REFRESH_SECRET must be set and at least 32 characters long.');
  }
  if (!env.PHONE_HASH_PEPPER || env.PHONE_HASH_PEPPER.length < 32) {
    throw new Error(
      'PHONE_HASH_PEPPER must be set and at least 32 characters long (generate: openssl rand -hex 32).',
    );
  }

  if (authMode === 'supabase') {
    if (!env.SUPABASE_URL) {
      throw new Error('SUPABASE_URL is required when AUTH_MODE=supabase.');
    }
    // Phone OTP only needs the public anon key. The service-role key is never required
    // for user-facing OTP flows and must not be used for them.
    if (!env.SUPABASE_ANON_KEY) {
      throw new Error('SUPABASE_ANON_KEY is required when AUTH_MODE=supabase.');
    }
  }

  if (nodeEnv === 'production' && !env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required when NODE_ENV=production.');
  }
}

export function buildSslConfig(
  sslModeRaw?: string,
  hasDatabaseUrl = false,
): false | { rejectUnauthorized: boolean } {
  const defaultMode: DbSslMode = hasDatabaseUrl ? 'require' : 'disable';
  const mode = (sslModeRaw || defaultMode).trim() as DbSslMode;

  if (mode === 'disable') return false;
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full') return { rejectUnauthorized: true };
  throw new Error(`Invalid DB_SSL_MODE "${mode}". Use disable | require | verify-full.`);
}

export function buildTypeOrmConfig(env: NodeJS.ProcessEnv = process.env): TypeOrmModuleOptions {
  const databaseUrl = env.DATABASE_URL?.trim();
  const ssl = buildSslConfig(env.DB_SSL_MODE, Boolean(databaseUrl));
  const poolMax = parseInt(env.DB_POOL_MAX || '10', 10);
  const idleTimeoutMillis = parseInt(env.DB_IDLE_TIMEOUT_MS || '30000', 10);
  const connectionTimeoutMillis = parseInt(env.DB_CONNECTION_TIMEOUT_MS || '10000', 10);

  const extra = {
    max: Number.isFinite(poolMax) ? poolMax : 10,
    idleTimeoutMillis: Number.isFinite(idleTimeoutMillis) ? idleTimeoutMillis : 30000,
    connectionTimeoutMillis: Number.isFinite(connectionTimeoutMillis)
      ? connectionTimeoutMillis
      : 10000,
  };

  if (databaseUrl) {
    return {
      type: 'postgres',
      url: databaseUrl,
      ssl,
      synchronize: false,
      extra,
    };
  }

  return {
    type: 'postgres',
    host: env.DB_HOST || 'localhost',
    port: parseInt(env.DB_PORT || '5432', 10),
    username: env.DB_USER || 'mobility',
    password: env.DB_PASSWORD || 'mobility_dev_pass',
    database: env.DB_NAME || 'shared_mobility',
    ssl,
    synchronize: false,
    extra,
  };
}

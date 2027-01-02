import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { DataSource } from 'typeorm';

// AuthModule builds an OTP provider at boot. This suite mints JWTs directly and never sends an
// OTP, so the dev wiring is only used to let the app start; it is not exercised.
process.env.AUTH_MODE = process.env.AUTH_MODE === 'supabase' ? 'supabase' : 'dev_mock';
process.env.NODE_ENV = 'test';

import { AppModule } from '../src/app.module';

/**
 * Live integration tests run against the configured database (Supabase or local Postgres+PostGIS)
 * and Redis. Opt in with RUN_LIVE_INT_TESTS=true. With a remote DATABASE_URL they additionally
 * require INT_TEST_ALLOW_REMOTE_DB=true.
 */
const enabled = process.env.RUN_LIVE_INT_TESTS === 'true';
const remoteGuardOk = !process.env.DATABASE_URL || process.env.INT_TEST_ALLOW_REMOTE_DB === 'true';
const describeLive = enabled && remoteGuardOk ? describe : describe.skip;

describeLive('Live integration: infrastructure health + auth guards', () => {
  let app: INestApplication;
  let ds: DataSource;
  let adminToken: string;
  let passengerToken: string;
  const suffix = Date.now().toString(36);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();

    ds = app.get(DataSource);
    const jwt = app.get(JwtService, { strict: false });
    const mint = async (role: 'admin' | 'passenger') => {
      const rows = await ds.query(
        `INSERT INTO users (role, phone_hash, phone_masked, full_name, is_simulated)
         VALUES ($1, $2, '+91-XXXXXX0000', 'Int Test', true) RETURNING id`,
        [role, `inttest-${suffix}-found-${role}`],
      );
      return jwt.sign(
        { sub: rows[0].id, role, fullName: 'Int Test', phoneMasked: '+91-XXXXXX0000' },
        { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '10m' },
      );
    };
    adminToken = await mint('admin');
    passengerToken = await mint('passenger');
  });

  afterAll(async () => {
    if (ds?.isInitialized) {
      await ds.query(`DELETE FROM users WHERE phone_hash LIKE $1`, [`inttest-${suffix}-found-%`]);
    }
    await app?.close();
  });

  it('GET /health/live is public', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);
    expect(res.body.status).toBe('ok');
  });

  it('GET /health/ready confirms Postgres and Redis are live and reveals nothing else', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.services.postgres).toEqual({ status: 'up' });
    expect(res.body.services.redis).toEqual({ status: 'up' });
    expect(JSON.stringify(res.body)).not.toMatch(/postgis|authMode|sslEnabled/i);
  });

  it('the detailed /health report requires an admin token', async () => {
    await request(app.getHttpServer()).get('/api/v1/health').expect(401);
    await request(app.getHttpServer())
      .get('/api/v1/health')
      .set('Authorization', `Bearer ${passengerToken}`)
      .expect(403);

    const res = await request(app.getHttpServer())
      .get('/api/v1/health')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(res.body.services.postgres.status).toBe('up');
    expect(res.body.services.postgres.postgis).toMatch(/^\d+\.\d+/); // real PostGIS is installed
    expect(res.body.services.redis.status).toBe('up');
    // Not configured must be reported as such, never faked as "up".
    if (!process.env.SUPABASE_URL) {
      expect(res.body.services.supabaseAuth.status).toBe('not_configured');
    }
  });

  it('rejects unauthenticated access to protected routes', async () => {
    await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);
    await request(app.getHttpServer()).get('/api/v1/passenger/profile').expect(401);
    await request(app.getHttpServer()).get('/api/v1/health/admin-check').expect(401);
  });

  it('enforces RBAC: passenger token cannot reach admin routes, admin token can', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/health/admin-check')
      .set('Authorization', `Bearer ${passengerToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/v1/health/admin-check')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  it('applies all three migrations to the connected database', async () => {
    const rows = await ds.query(`SELECT name FROM migrations ORDER BY id`);
    expect(rows.map((r: { name: string }) => r.name)).toEqual([
      'InitialSchema1700000000001',
      'SupabaseAuthAndRls1700000000002',
      'BookingHardening1700000000003',
    ]);
  });

  it('has row level security enabled on every application table', async () => {
    const rows = await ds.query(
      `SELECT c.relname FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
         AND c.relname NOT IN ('migrations', 'spatial_ref_sys')`,
    );
    expect(rows).toEqual([]);
  });
});

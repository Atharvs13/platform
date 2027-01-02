import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { DataSource } from 'typeorm';

// These tests must run under the development mock OTP provider wiring only because the
// AuthModule builds a provider at boot. Tokens are minted directly below, so no OTP is used.
process.env.AUTH_MODE = process.env.AUTH_MODE === 'supabase' ? 'supabase' : 'dev_mock';
process.env.NODE_ENV = 'test';

import { AppModule } from '../src/app.module';
import { ROUTING_PROVIDER } from '../src/modules/routing/routing.provider';

/**
 * LIVE integration tests: real NestJS app + real JWT guards + real PostgreSQL/PostGIS + real Redis.
 *
 * Opt-in:   RUN_LIVE_INT_TESTS=true
 * Safety:   when DATABASE_URL is set (i.e. a managed Supabase database) the suite refuses to run
 *           unless INT_TEST_ALLOW_REMOTE_DB=true. It only creates rows whose phone_hash starts
 *           with "inttest-" and removes them afterwards.
 *
 * Only the routing provider (OSRM, an external HTTP service) is replaced by a deterministic
 * stub that honestly labels its output as `haversine_fallback`.
 */
const enabled = process.env.RUN_LIVE_INT_TESTS === 'true';
const remoteGuardOk = !process.env.DATABASE_URL || process.env.INT_TEST_ALLOW_REMOTE_DB === 'true';
const describeLive = enabled && remoteGuardOk ? describe : describe.skip;

const PICKUP = { lat: 18.5793, lng: 73.9089, label: 'Pune Airport Arrivals' };
const DROP = { lat: 18.5018, lng: 73.8636, label: 'Swargate Bus Stand' };

describeLive('Live integration: booking API + PostgreSQL/PostGIS', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  const suffix = Date.now().toString(36);
  const createdRideIds = new Set<string>();
  const track = (res: { body?: { ride?: { id?: string } } }) => {
    const id = res.body?.ride?.id;
    if (id) createdRideIds.add(id);
    return res;
  };
  const seeded: { passengerA?: Seeded; passengerB?: Seeded; driver?: Seeded } = {};

  interface Seeded {
    userId: string;
    profileId?: string;
    token: string;
  }

  async function seedUser(
    label: string,
    role: 'passenger' | 'driver',
    fullName: string,
  ): Promise<Seeded> {
    const rows = await ds.query(
      `INSERT INTO users (role, phone_hash, phone_masked, full_name, is_simulated)
       VALUES ($1, $2, '+91-XXXXXX0000', $3, true) RETURNING id`,
      [role, `inttest-${suffix}-${label}`, fullName],
    );
    const userId = rows[0].id as string;
    let profileId: string | undefined;
    if (role === 'passenger') {
      const p = await ds.query(
        `INSERT INTO passenger_profiles (user_id) VALUES ($1) RETURNING id`,
        [userId],
      );
      profileId = p[0].id;
    } else {
      await ds.query(`INSERT INTO driver_profiles (user_id, license_number) VALUES ($1, $2)`, [
        userId,
        `INTTEST-${suffix}-${label}`,
      ]);
    }
    const token = jwt.sign(
      { sub: userId, role, fullName, phoneMasked: '+91-XXXXXX0000' },
      { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '10m' },
    );
    return { userId, profileId, token };
  }

  // The real rate limiter stays ON. Every call comes from its own client IP (trusted proxy header)
  // so unrelated tests do not consume each other's quota; the dedicated test below reuses one IP.
  let ipCounter = 0;
  const http = (fixedIp?: string) => {
    const n = ipCounter++;
    const ip = fixedIp ?? `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
    const agent = request(app.getHttpServer());
    return {
      get: (url: string) => agent.get(url).set('X-Forwarded-For', ip),
      post: (url: string) => agent.post(url).set('X-Forwarded-For', ip),
    };
  };

  const auth = (s: Seeded) => ({ Authorization: `Bearer ${s.token}` });
  const ridePayload = { rideMode: 'shared', pickup: PICKUP, drop: DROP };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ROUTING_PROVIDER)
      .useValue({
        getRoute: async () => ({
          distanceMeters: 16000,
          durationSeconds: 1500,
          polyline: null,
          source: 'haversine_fallback',
        }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    await app.init();

    ds = app.get(DataSource);
    jwt = app.get(JwtService, { strict: false });

    seeded.passengerA = await seedUser('a', 'passenger', 'Aarav Kulkarni');
    seeded.passengerB = await seedUser('b', 'passenger', 'Priya Deshmukh');
    seeded.driver = await seedUser('d', 'driver', 'Driver Test');
  });

  afterAll(async () => {
    if (ds?.isInitialized) {
      const prefix = `inttest-${suffix}-%`;
      // Rides are not cascaded from passengers, so delete every ride this suite created by id,
      // plus any still linked to a test passenger, before removing the test users.
      if (createdRideIds.size > 0) {
        await ds.query(`DELETE FROM rides WHERE id = ANY($1::uuid[])`, [[...createdRideIds]]);
      }
      await ds.query(
        `DELETE FROM rides WHERE id IN (
           SELECT rp.ride_id FROM ride_passengers rp
           JOIN passenger_profiles pp ON pp.id = rp.passenger_id
           JOIN users u ON u.id = pp.user_id
           WHERE u.phone_hash LIKE $1)`,
        [prefix],
      );
      await ds.query(`DELETE FROM users WHERE phone_hash LIKE $1`, [prefix]);
    }
    await app?.close();
  });

  describe('authentication and role-based access', () => {
    it('rejects every booking endpoint without a token (401)', async () => {
      const client = http();
      await client.post('/api/v1/passenger/rides/request').send(ridePayload).expect(401);
      await client.get('/api/v1/passenger/rides/history').expect(401);
      await client
        .get('/api/v1/passenger/rides/11111111-1111-4111-8111-111111111111')
        .expect(401);
      await client
        .post('/api/v1/passenger/rides/11111111-1111-4111-8111-111111111111/cancel')
        .send({})
        .expect(401);
    });

    it('rejects a garbage bearer token (401)', async () => {
      await http()
        .get('/api/v1/passenger/rides/history')
        .set('Authorization', 'Bearer not.a.jwt')
        .expect(401);
    });

    it('forbids a driver token on passenger endpoints (403)', async () => {
      await http()
        .post('/api/v1/passenger/rides/request')
        .set(auth(seeded.driver!))
        .send(ridePayload)
        .expect(403);
    });
  });

  describe('rate limiting', () => {
    it('throttles ride requests from a single client IP with 429', async () => {
      const client = http('203.0.113.77');
      const statuses: number[] = [];
      for (let i = 0; i < 12; i++) {
        const res = await client
          .post('/api/v1/passenger/rides/request')
          .set(auth(seeded.passengerA!))
          .send({ rideMode: 'bogus' });
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
      expect(statuses).toContain(429);
    });
  });

  describe('input validation (400)', () => {
    const post = (body: unknown) =>
      http()
        .post('/api/v1/passenger/rides/request')
        .set(auth(seeded.passengerA!))
        .send(body as object);

    it.each([
      ['latitude above 90', { ...ridePayload, pickup: { ...PICKUP, lat: 91 } }],
      ['longitude below -180', { ...ridePayload, drop: { ...DROP, lng: -181 } }],
      ['string coordinates', { ...ridePayload, pickup: { ...PICKUP, lat: '18.5' } }],
      ['missing drop', { rideMode: 'solo', pickup: PICKUP }],
      ['unknown ride mode', { ...ridePayload, rideMode: 'pool' }],
      ['unknown extra field', { ...ridePayload, passengerId: 'someone-else' }],
      ['identical pickup and drop', { ...ridePayload, drop: { ...PICKUP, label: 'Same place' } }],
    ])('rejects %s', async (_name, body) => {
      await post(body).expect(400);
    });

    it('rejects a non-UUID ride id (400)', async () => {
      await http()
        .get('/api/v1/passenger/rides/not-a-uuid')
        .set(auth(seeded.passengerA!))
        .expect(400);
    });

    it('rejects out-of-range history pagination (400)', async () => {
      await http()
        .get('/api/v1/passenger/rides/history?limit=1000')
        .set(auth(seeded.passengerA!))
        .expect(400);
    });
  });

  describe('ride lifecycle', () => {
    let rideId: string;

    it('creates a ride in "matching" with PostGIS points, fare and audit events', async () => {
      const res = await http()
        .post('/api/v1/passenger/rides/request')
        .set(auth(seeded.passengerA!))
        .send(ridePayload)
        .expect(201);

      track(res);
      rideId = res.body.ride.id;
      expect(res.body.ride.status).toBe('matching');
      expect(res.body.ride.routingSource).toBe('haversine_fallback');
      expect(res.body.fareBreakdown.totalFareInr).toBeGreaterThan(0);

      const geo = await ds.query(
        `SELECT ST_Y(pickup_location::geometry) AS lat, ST_X(pickup_location::geometry) AS lng
         FROM ride_requests WHERE id = $1`,
        [res.body.ride.rideRequestId],
      );
      expect(Number(geo[0].lat)).toBeCloseTo(PICKUP.lat, 5);
      expect(Number(geo[0].lng)).toBeCloseTo(PICKUP.lng, 5);

      const events = await ds.query(
        `SELECT event_type FROM ride_events WHERE ride_id = $1 ORDER BY created_at, id`,
        [rideId],
      );
      expect(events.map((e: { event_type: string }) => e.event_type)).toEqual(
        expect.arrayContaining(['RIDE_REQUESTED', 'MATCHING_STARTED']),
      );
    });

    it('rejects a second active request from the same passenger (409)', async () => {
      await http()
        .post('/api/v1/passenger/rides/request')
        .set(auth(seeded.passengerA!))
        .send(ridePayload)
        .expect(409);
    });

    it('returns the ride to its owner without internal fields', async () => {
      const res = await http()
        .get(`/api/v1/passenger/rides/${rideId}`)
        .set(auth(seeded.passengerA!))
        .expect(200);

      expect(res.body.ride.id).toBe(rideId);
      expect(res.body.ride.status).toBe('matching');
      expect(res.body.passengers).toHaveLength(1);
      expect(res.body.passengers[0].isSelf).toBe(true);
      const serialized = JSON.stringify(res.body);
      for (const forbidden of ['phone_hash', 'phoneHash', 'is_simulated', 'isSimulated', 'driver_id', 'refresh']) {
        expect(serialized).not.toContain(forbidden);
      }
    });

    it('hides the ride from another passenger with 404 (no existence leak)', async () => {
      await http()
        .get(`/api/v1/passenger/rides/${rideId}`)
        .set(auth(seeded.passengerB!))
        .expect(404);
    });

    it('lists only the caller\'s own rides in history', async () => {
      const a = await http()
        .get('/api/v1/passenger/rides/history')
        .set(auth(seeded.passengerA!))
        .expect(200);
      expect(a.body.rides.map((r: { id: string }) => r.id)).toContain(rideId);
      expect(a.body.pagination).toEqual(expect.objectContaining({ limit: 20, offset: 0 }));

      const b = await http()
        .get('/api/v1/passenger/rides/history')
        .set(auth(seeded.passengerB!))
        .expect(200);
      expect(b.body.rides).toEqual([]);
    });

    it('refuses cancellation by a different passenger (404) and leaves the ride untouched', async () => {
      await http()
        .post(`/api/v1/passenger/rides/${rideId}/cancel`)
        .set(auth(seeded.passengerB!))
        .send({ reason: 'not mine' })
        .expect(404);
      const row = await ds.query(`SELECT status FROM rides WHERE id = $1`, [rideId]);
      expect(row[0].status).toBe('matching');
    });

    it('cancels the ride for its owner and records the audit event', async () => {
      const res = await http()
        .post(`/api/v1/passenger/rides/${rideId}/cancel`)
        .set(auth(seeded.passengerA!))
        .send({ reason: 'Plans changed' })
        .expect(200);
      expect(res.body).toEqual({ rideId, status: 'cancelled', reason: 'Plans changed' });

      const state = await ds.query(
        `SELECT r.status, rr.status AS request_status, rp.status AS passenger_status
         FROM rides r
         JOIN ride_passengers rp ON rp.ride_id = r.id
         JOIN ride_requests rr ON rr.id = rp.ride_request_id
         WHERE r.id = $1`,
        [rideId],
      );
      expect(state[0]).toEqual({
        status: 'cancelled',
        request_status: 'cancelled',
        passenger_status: 'cancelled',
      });
      const ev = await ds.query(
        `SELECT 1 FROM ride_events WHERE ride_id = $1 AND event_type = 'RIDE_CANCELLED'`,
        [rideId],
      );
      expect(ev).toHaveLength(1);
    });

    it('rejects cancelling an already-cancelled ride (409 invalid transition)', async () => {
      await http()
        .post(`/api/v1/passenger/rides/${rideId}/cancel`)
        .set(auth(seeded.passengerA!))
        .send({})
        .expect(409);
    });

    it('lets the passenger book again after cancelling', async () => {
      const res = await http()
        .post('/api/v1/passenger/rides/request')
        .set(auth(seeded.passengerA!))
        .send({ ...ridePayload, rideMode: 'solo' })
        .expect(201);
      track(res);
      await http()
        .post(`/api/v1/passenger/rides/${res.body.ride.id}/cancel`)
        .set(auth(seeded.passengerA!))
        .send({})
        .expect(200);
    });
  });

  describe('duplicate and concurrent requests', () => {
    it('allows exactly one of two simultaneous requests from the same passenger', async () => {
      const send = () =>
        http()
          .post('/api/v1/passenger/rides/request')
          .set(auth(seeded.passengerB!))
          .send(ridePayload);
      const [r1, r2] = await Promise.all([send(), send()]);
      expect([r1.status, r2.status].sort()).toEqual([201, 409]);

      const open = await ds.query(
        `SELECT count(*)::int AS n FROM ride_requests
         WHERE passenger_id = $1 AND status IN ('requested','matching','matched','assigned','in_progress')`,
        [seeded.passengerB!.profileId],
      );
      expect(open[0].n).toBe(1);

      const created = [r1, r2].find((r) => r.status === 201)!;
      track(created);
      await http()
        .post(`/api/v1/passenger/rides/${created.body.ride.id}/cancel`)
        .set(auth(seeded.passengerB!))
        .send({})
        .expect(200);
    });
  });

  describe('database-level guarantees', () => {
    it('rejects an invalid ride state transition written directly to the table', async () => {
      const ride = await ds.query(
        `INSERT INTO rides (ride_type, status, max_seats, occupied_seats, is_simulated)
         VALUES ('solo', 'matching', 1, 1, true) RETURNING id`,
      );
      createdRideIds.add(ride[0].id);
      await expect(
        ds.query(`UPDATE rides SET status = 'completed' WHERE id = $1`, [ride[0].id]),
      ).rejects.toThrow(/Invalid ride state transition/);
      // a valid transition still works
      await ds.query(`UPDATE rides SET status = 'cancelled' WHERE id = $1`, [ride[0].id]);
      // and terminal states cannot be left
      await expect(
        ds.query(`UPDATE rides SET status = 'matching' WHERE id = $1`, [ride[0].id]),
      ).rejects.toThrow(/Invalid ride state transition/);
    });

    it('enforces one open ride request per passenger with a partial unique index', async () => {
      const insert = () =>
        ds.query(
          `INSERT INTO ride_requests (passenger_id, ride_mode, pickup_location, pickup_label,
             drop_location, drop_label, status, is_simulated)
           VALUES ($1, 'solo', ST_SetSRID(ST_MakePoint(73.9, 18.5), 4326)::geography, 'p',
             ST_SetSRID(ST_MakePoint(73.8, 18.4), 4326)::geography, 'd', 'matching', true)`,
          [seeded.passengerA!.profileId],
        );
      await insert();
      await expect(insert()).rejects.toThrow(/uq_ride_requests_one_open_per_passenger|duplicate key/);
      await ds.query(`DELETE FROM ride_requests WHERE passenger_id = $1`, [
        seeded.passengerA!.profileId,
      ]);
    });

    it('has supporting indexes for history and status lookups', async () => {
      const idx = await ds.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
         AND indexname IN ('idx_ride_passengers_passenger_status','idx_ride_requests_passenger_created',
                           'idx_rides_status_created','uq_ride_requests_one_open_per_passenger')`,
      );
      expect(idx).toHaveLength(4);
    });
  });
});
